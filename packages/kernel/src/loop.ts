import { createChannel } from "./channel.ts";
import { contextStatus, contextTokens, defaultCompactionFor, planCompaction, shouldCompact } from "./compaction.ts";
import type { CompactionConfig, ContextStatus } from "./compaction.ts";
import { usageTotals } from "./usage.ts";
import { BLOCKED_AFTER, currentGoal, describeRemaining, endGoal, judgeChecklist, parseChecklist, startGoal } from "./goal.ts";
import { defaultPrompts, fill } from "./prompts.ts";
import type { Prompts } from "./prompts.ts";
import { createHookSet } from "./hooks.ts";
import { diffSystem, renderSystem, replaySystem } from "./system.ts";
import type { SystemState } from "./system.ts";
import type { HookSet } from "./hooks.ts";
import { ProviderError } from "./types.ts";
import type {
  Content,
  Environment,
  Event,
  GoalRecord,
  EventTransform,
  LlmClient,
  LlmEvent,
  Log,
  LogEntry,
  Message,
  PauseReason,
  Plugin,
  RunEndReason,
  StopReason,
  ThinkingLevel,
  Tool,
  ToolCall,
  ToolResult,
  Usage,
  UsageTotals,
} from "./types.ts";

export interface KernelConfig {
  llm: LlmClient;
  env: Environment;
  system: string;
  tools?: Tool[];
  plugins?: Plugin[];
  maxTokens?: number;
  thinking?: ThinkingLevel;
  now?: () => number;
  /** Compaction is on by default; `false` turns it off. */
  compaction?: false | Partial<CompactionConfig>;
  /** Opens a goal the first time a log is run. The agent is checked against it before it may stop. */
  goal?: { objective: string; verify?: string };
  prompts?: Partial<Prompts>;
  /** Called whenever a tool or plugin reports a change, even when no run is active, so the caller can decide to start one. */
  onSignal?(log: Log, text: string, options?: { wake?: boolean }): void;
}

export type UserInput = string | Content[];

export interface RunResult {
  reason: RunEndReason;
  pause?: PauseReason;
  error?: string;
  /** What kind of provider failure ended the run (network, overloaded, rate_limit, auth, invalid_request ...), so a host can tell a service outage from a request that was wrong. */
  kind?: ProviderError["kind"];
  transport?: ProviderError["transport"];
}

export interface RunOptions {
  /**
   * Compact the history before anything else in this run, whatever its size (a person asked for it). It happens after an interrupted run has been
   * put right and before the new input, if any, is added, so that input is not part of the summary. Without input the run ends after the compaction,
   * unless the conversation ends with something the model has not answered. Works also when automatic compaction is off; then the defaults apply.
   * Whether it happened shows as a `compaction` event; there is none when there was nothing worth summarising.
   */
  compact?: boolean;
}

export interface RunHandle {
  events: AsyncIterable<Event>;
  result: Promise<RunResult>;
  /** Handled when the agent would otherwise stop. */
  queue(text: string): void;
  /** Handled before the next model request. */
  steer(text: string): void;
  cancel(): void;
}

export interface Kernel {
  /**
   * The single entry for starting, resuming and following up. The tail of the log decides what happens:
   * unanswered user input or tool results go to the model, a finished reply ends the run immediately.
   */
  run(log: Log, input?: UserInput, options?: RunOptions): RunHandle;
  /** What the agent has not been told yet, and the background work it is still waiting for. Lets a host wake an agent that went quiet. */
  pending(log: Log): { signals: string[]; watching: string[] };
  /** The goal of the conversation, from the log: undefined when there never was one. */
  goal(log: Log): Promise<GoalRecord | undefined>;
  /** Sets the goal of the conversation, replacing an earlier one. It is checked before a run may stop. Fails while a run is active. */
  setGoal(log: Log, goal: { objective: string; verify?: string }): Promise<void>;
  /** Ends the goal: it counts as complete and is not checked any more. Fails while a run is active. */
  clearGoal(log: Log): Promise<void>;
  /** How full the conversation is: tokens used, the window, what is free, and where compaction starts. */
  context(log: Log): Promise<ContextStatus>;
  /** What the conversation has spent so far, counted from the log. */
  usage(log: Log): Promise<UsageTotals>;
}

const CANCELLED_RESULT = "The run was cancelled before this tool finished.";
const INTERRUPTED_NOTE = "[The user interrupted this request before it was answered.]";
const INTERRUPTED_RESULT = "This tool was interrupted and may have partially run. Check the current state before deciding what to do.";
const TRUNCATED_RESULT = "Your output was cut off before this tool call was complete, so it was not run. Split the work into smaller parts and try again.";
const RAW_PREVIEW = 200;
const INVALID_RESULT = "The tool finished but returned no usable result. Check the current state before deciding what to do.";

/** What the model is told about a call that was not run. */
function invalidCallResult(call: InvalidCall): string {
  if (call.reason === "cut_off") return TRUNCATED_RESULT;
  const raw = call.raw ?? "";
  const shown = raw.length > RAW_PREVIEW ? `${raw.slice(0, RAW_PREVIEW)}…` : raw;
  return `The arguments of this tool call were not one valid JSON object, so it was not run. Received: ${JSON.stringify(shown)}. Call the tool again with its arguments as a JSON object.`;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Arguments as text, for the note to the model. */
function rawOf(args: unknown): string {
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args) ?? String(args);
  } catch {
    return String(args);
  }
}

const ABORTED = Symbol("aborted");

/** The promise's value, or ABORTED as soon as the signal fires. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve(ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Enough of a part for the log and the wire not to fail on it (a null part stopped the run). */
const isPart = (part: unknown): part is Content => isPlainObject(part) && typeof part.type === "string";

/**
 * A result the log and every provider can take. A tool or plugin that returns something else (nothing, a string, content that is not a list,
 * parts that are not parts) gets its usable text kept and a note; without this one bad return stops the run, and because the call stays open,
 * every later run repeats the call and stops again.
 */
function validResult(value: unknown): ToolResult {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if (!isPlainObject(value) || !Array.isArray(value.content)) return errorResult(INVALID_RESULT);
  const parts = value.content.filter(isPart);
  if (parts.length === value.content.length) return value as unknown as ToolResult;
  return { ...(value as unknown as ToolResult), content: parts.length > 0 ? parts : [{ type: "text", text: INVALID_RESULT }] };
}

function toContent(input: UserInput): Content[] {
  return typeof input === "string" ? [{ type: "text", text: input }] : input;
}

/** Runs the model's events through the transforms that request hooks asked for, in order. */
async function* throughTransforms(transforms: readonly EventTransform[], source: AsyncIterable<LlmEvent>): AsyncGenerator<LlmEvent> {
  const run = (events: LlmEvent[], from: number): LlmEvent[] => transforms.slice(from).reduce((current, transform) => current.flatMap((event) => transform.push(event)), events);
  for await (const event of source) yield* run([event], 0);
  for (const [index, transform] of transforms.entries()) yield* run(transform.flush(), index + 1);
}

function toolCallsOf(message: Message): ToolCall[] {
  return message.content.flatMap((part) => (part.type === "tool_call" ? [{ id: part.id, name: part.name, args: part.args }] : []));
}

interface ModelTurn {
  message: Message;
  /** The `message_start` event was already sent, before the first word. */
  announced: boolean;
  calls: ToolCall[];
  /** Calls that were not run (cut off, or arguments that are not an object); each gets an error result. */
  invalid: InvalidCall[];
}

interface InvalidCall {
  id: string;
  name: string;
  reason: "cut_off" | "not_an_object";
  raw?: string;
}

export function createKernel(config: KernelConfig): Kernel {
  const now = config.now ?? Date.now;
  const prompts: Prompts = { ...defaultPrompts, ...config.prompts };
  const defaults = defaultCompactionFor(config.llm.model.contextWindow);
  // a caller who gives `reserveTokens` (and no share) gets exactly that, as before; the share is for the default
  const given = config.compaction === false ? undefined : config.compaction;
  const compactionConfig: CompactionConfig | undefined =
    config.compaction === false ? undefined : { ...defaults, ...(given?.reserveTokens !== undefined && given.reserveFraction === undefined ? { reserveFraction: 0 } : {}), ...given };
  const activeLogs = new WeakSet<Log>();
  // Plugins are set up once. Failures of their handlers are reported to the runs that are active.
  const failureReporters = new Set<(plugin: string, hook: string, error: unknown) => void>();
  const pluginEmitters = new Set<(plugin: string, data: unknown) => void>();
  // Changes that tools reported and the agent has not been told about yet, kept per conversation across runs.
  const pendingSignals = new WeakMap<Log, string[]>();
  const watchedWork = new WeakMap<Log, Set<{ label: string }>>();
  const hooks: HookSet = createHookSet(
    config.plugins ?? [],
    config.tools ?? [],
    (plugin, hook, error) => {
      for (const report of failureReporters) report(plugin, hook, error);
    },
    (plugin, data) => {
      for (const send of pluginEmitters) send(plugin, data);
    },
  );
  const toolByName = new Map(hooks.tools.map((tool) => [tool.name, tool]));

  function run(log: Log, input?: UserInput, runOptions: RunOptions = {}): RunHandle {
    if (activeLogs.has(log)) throw new Error("this log already has an active run");
    activeLogs.add(log);

    const channel = createChannel<Event>();
    const controller = new AbortController();
    const steered: string[] = [];
    const queued: string[] = [];
    let cancelled = false;
    let finished = false;

    // A failure inside an event observer is shown to the caller only; sending it to the observers again would loop.
    const reportFailure = (plugin: string, hook: string, error: unknown) => emit({ type: "plugin", name: plugin, data: { hook, error: String(error) } }, hook !== "event");
    failureReporters.add(reportFailure);
    const sendPluginEvent = (plugin: string, data: unknown) => emit({ type: "plugin", name: plugin, data });
    pluginEmitters.add(sendPluginEvent);

    function emit(event: Event, notifyObservers = true): void {
      channel.push(event);
      if (notifyObservers) hooks.event(event);
    }

    async function appendMessage(message: Message): Promise<LogEntry> {
      return log.append({ type: "message", message });
    }

    /** A message from the person, added while the run goes on: the screen is told when the agent takes it. */
    async function appendAndAnnounce(message: Message): Promise<void> {
      await appendMessage(message);
      emit({ type: "message_end", message });
    }

    function userMessage(content: Content[]): Message {
      return { role: "user", content, ts: now() };
    }

    function toolMessage(call: ToolCall, result: ToolResult): Message {
      return {
        role: "tool",
        content: result.content,
        ts: now(),
        toolCallId: call.id,
        toolName: call.name,
        ...(result.isError ? { isError: true } : {}),
      };
    }

    // ----- system prompt and tool list, recorded in the log -----

    let systemState: SystemState = { sections: {}, tools: [] };

    /** Writes a patch when the configuration differs from what the log says, then keeps the log's version for the requests. */
    async function syncSystem(): Promise<void> {
      const desired = { system: config.system, tools: hooks.tools.map(({ name, description, parameters }) => ({ name, description, parameters })) };
      const patch = diffSystem(replaySystem(await log.branch()), desired);
      if (patch) await log.append({ type: "system_patch", ...patch });
      systemState = replaySystem(await log.branch());
    }

    // ----- signals -----

    const reportChange = (text: string, wake?: boolean): void => {
      const list = pendingSignals.get(log) ?? [];
      list.push(text);
      pendingSignals.set(log, list);
      config.onSignal?.(log, text, wake === undefined ? undefined : { wake });
      if (!finished) emit({ type: "signal", text });
    };

    const watchWork = (label: string, options?: { wake?: boolean }): ((text: string, ending?: { wake?: boolean }) => void) => {
      const entry = { label };
      const set = watchedWork.get(log) ?? new Set();
      set.add(entry);
      watchedWork.set(log, set);
      return (text, ending) => {
        if (set.delete(entry)) reportChange(text, ending?.wake ?? options?.wake);
      };
    };

    /** Tells the agent what changed, as one message in a fixed form. */
    async function deliverSignals(): Promise<boolean> {
      const list = pendingSignals.get(log);
      if (!list || list.length === 0) return false;
      pendingSignals.set(log, []);
      const body = `Notice: since your last turn, these changes happened (details are not included; check with your tools if relevant):\n${list.map((text) => `- ${text}`).join("\n")}`;
      await log.append({ type: "custom_message", customType: "signal", content: [{ type: "text", text: body }] });
      return true;
    }

    // ----- tools -----

    async function executeCall(call: ToolCall): Promise<ToolResult> {
      const tool = toolByName.get(call.name);
      if (!tool) return errorResult(`Tool '${call.name}' is not available.`);
      const checked = await untilAborted(hooks.toolBefore(call, { log, env: config.env, signal: controller.signal, tool: (name) => toolByName.get(name) }), controller.signal);
      if (checked === ABORTED || controller.signal.aborted) return errorResult(CANCELLED_RESULT);
      const { decision, args } = checked;
      if (decision.kind === "deny") return errorResult(`Not allowed: ${decision.reason}`);

      emit({ type: "tool_start", call: { ...call, args } });
      if (tool.replay === "never" && tool.effect !== "read") {
        await log.append({ type: "tool_started", toolCallId: call.id, toolName: call.name });
      }
      let started = false;
      const base = async (): Promise<ToolResult> => {
        if (controller.signal.aborted) return errorResult(CANCELLED_RESULT); // a wrapper that answers after a cancel must not run the tool
        started = true;
        try {
          return await tool.execute(args, { env: config.env, signal: controller.signal, callId: call.id, log, notify: reportChange, watch: watchWork });
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error));
        }
      };
      // A cancel ends the wait even when a wrapper never answers (it gets no signal); what it returns later is ignored.
      const ran = await untilAborted(hooks.toolRun({ ...call, args }, base), controller.signal);
      // A tool that had started may still finish its effect after the cancel, so it is reported as after a crash.
      if (ran === ABORTED) return errorResult(started ? INTERRUPTED_RESULT : CANCELLED_RESULT);
      // tools and wrappers written in plain JavaScript can return anything; what goes into the log must be a result
      return validResult(hooks.toolAfter(call, validResult(ran)));
    }

    async function finishCall(call: ToolCall): Promise<void> {
      const result = await executeCall(call);
      await appendMessage(toolMessage(call, result));
      emit({ type: "tool_end", call, result });
    }

    /** Runs the calls of one assistant message: read-only tools in parallel, everything else one at a time. */
    async function executeCalls(calls: ToolCall[]): Promise<void> {
      let parallel: Promise<void>[] = [];
      for (const call of calls) {
        const tool = toolByName.get(call.name);
        const isParallel = (tool?.executionMode ?? (tool?.effect === "read" ? "parallel" : "serial")) === "parallel";
        if (isParallel) {
          parallel.push(finishCall(call));
          continue;
        }
        await Promise.all(parallel);
        parallel = [];
        if (controller.signal.aborted) break;
        await finishCall(call);
      }
      await Promise.all(parallel);
    }

    /** A cancelled request is closed with a note, so the next message is not answered together with it. */
    async function noteInterruption(): Promise<void> {
      const last = (await log.project()).at(-1);
      if (!last || last.role === "assistant") return;
      await appendMessage({ role: "assistant", content: [{ type: "text", text: INTERRUPTED_NOTE }], ts: now(), stop: "stop" });
    }

    /**
     * The calls of the last assistant message that have no result after it. A result answers a call only when it follows that call's message:
     * an older result with the same id (logs written before ids were made unique) does not.
     */
    const openCalls = (branch: readonly LogEntry[]): { calls: ToolCall[]; started: Set<string> } => {
      let last = -1;
      for (const [index, entry] of branch.entries()) if (entry.type === "message" && entry.message.role === "assistant") last = index;
      if (last === -1) return { calls: [], started: new Set() };
      const after = branch.slice(last + 1);
      const answered = new Set(after.flatMap((entry) => (entry.type === "message" && entry.message.toolCallId ? [entry.message.toolCallId] : [])));
      const started = new Set(after.flatMap((entry) => (entry.type === "tool_started" ? [entry.toolCallId] : [])));
      const message = (branch[last] as Extract<LogEntry, { type: "message" }>).message;
      return { calls: toolCallsOf(message).filter((call) => !answered.has(call.id)), started };
    };

    /** After a cancel or a crash: give every call without a result an error result so the log stays valid. */
    async function closeOpenCalls(text: string): Promise<void> {
      for (const call of openCalls(await log.branch()).calls) await appendMessage(toolMessage(call, errorResult(text)));
    }

    /** Resume after a crash: finish the tool calls of the last assistant message that have no result. */
    async function recover(): Promise<void> {
      const { calls: open, started } = openCalls(await log.branch());
      const rerun: ToolCall[] = [];
      for (const call of open) {
        const tool = toolByName.get(call.name);
        if (tool?.replay === "never" && started.has(call.id)) {
          await appendMessage(toolMessage(call, errorResult(INTERRUPTED_RESULT)));
        } else {
          rerun.push(call);
        }
      }
      await executeCalls(rerun);
    }

    // ----- model -----

    /**
     * Builds the request for these messages and streams the reply through the transforms that the request hooks asked for. A turn of the agent passes the
     * `context` hook and gets the thinking level; a side request (the compaction summary, the goal check) skips both: what plugins add to the agent's view
     * (notes about limits, about the run) would come after the side request's own question. Every request passes the `request` hook.
     */
    function streamReply(messages: Message[], options: { turn: boolean }): AsyncIterable<LlmEvent> {
      const prepared = hooks.request({
        system: renderSystem(systemState),
        messages: options.turn ? hooks.context(messages) : messages,
        tools: systemState.tools,
        ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
        ...(options.turn && config.thinking !== undefined ? { thinking: config.thinking } : {}),
      });
      return throughTransforms(prepared.transforms, config.llm.stream(prepared.request, controller.signal));
    }

    async function callModel(messages: Message[]): Promise<ModelTurn> {
      let text = "";
      const providerParts: Content[] = [];
      const calls: ToolCall[] = [];
      const invalid: InvalidCall[] = [];
      let usage: Usage | undefined;
      let stop: StopReason = "stop";
      let announced = false;
      const announce = () => {
        if (announced) return;
        announced = true;
        emit({ type: "message_start", message: { role: "assistant", content: [], ts: now() } });
      };

      for await (const event of streamReply(messages, { turn: true })) {
        if (event.type === "text_delta" || event.type === "reasoning_delta" || event.type === "provider" || event.type === "tool_call") announce();
        if (event.type === "reasoning_delta") emit({ type: "reasoning_update", delta: event.delta });
        if (event.type === "text_delta") {
          text += event.delta;
          emit({ type: "message_update", delta: { type: "text", text: event.delta } });
        } else if (event.type === "provider") {
          providerParts.push({ type: "provider", vendor: event.vendor, data: event.data });
        } else if (event.type === "tool_call") {
          // every client is held to the same rule: a call runs only with one JSON object as its arguments
          if (isPlainObject(event.call.args)) calls.push(event.call);
          else invalid.push({ id: event.call.id, name: event.call.name, reason: "not_an_object", raw: rawOf(event.call.args) });
        } else if (event.type === "tool_call_truncated") {
          invalid.push({ id: event.id, name: event.name, reason: "cut_off" });
        } else if (event.type === "usage") {
          usage = event.usage;
        } else if (event.type === "restart") {
          text = "";
          providerParts.length = 0;
          calls.length = 0;
          invalid.length = 0;
          usage = undefined;
          stop = "stop";
          announced = false;
          emit({ type: "message_reset" });
        } else if (event.type === "done") {
          stop = event.stop;
        }
      }

      // Ids must be unique in the conversation: results are paired with calls by id, and plugins key saved output and reviews by it.
      // Providers that send no id get call_1, call_2, ... in every reply, and some repeat one id within a reply.
      const used = new Set((await log.branch()).flatMap((entry) => (entry.type === "message" ? toolCallsOf(entry.message).map((call) => call.id) : [])));
      const unique = (id: string): string => {
        let candidate = id || "call";
        for (let n = 2; used.has(candidate); n++) candidate = `${id || "call"}~${n}`;
        used.add(candidate);
        return candidate;
      };
      for (const [position, call] of calls.entries()) calls[position] = { ...call, id: unique(call.id) };
      for (const call of invalid) call.id = unique(call.id);

      const content: Content[] = [...providerParts];
      if (text) content.push({ type: "text", text });
      for (const call of calls) content.push({ type: "tool_call", id: call.id, name: call.name, args: call.args });
      for (const call of invalid) content.push({ type: "tool_call", id: call.id, name: call.name, args: {} });
      const message: Message = { role: "assistant", content, ts: now(), stop, ...(usage ? { usage } : {}) };
      return { message, calls, invalid, announced };
    }

    // ----- side requests: compaction and the goal check -----

    /** Asks the model something about the conversation without letting it act: tool calls are not run, and `acted` says whether there were any. */
    async function ask(messages: Message[], prompt: string): Promise<{ text: string; usage: Usage | undefined; acted: boolean }> {
      let text = "";
      let usage: Usage | undefined;
      let acted = false;
      for await (const event of streamReply([...messages, userMessage([{ type: "text", text: prompt }])], { turn: false })) {
        if (event.type === "text_delta") text += event.delta;
        else if (event.type === "usage") usage = event.usage;
        else if (event.type === "tool_call" || event.type === "tool_call_truncated") acted = true;
        else if (event.type === "restart") {
          text = "";
          usage = undefined;
          acted = false;
        }
      }
      return { text, usage, acted };
    }

    /** Replaces old history with a summary. Returns false when nothing was compacted. */
    async function compact(forced = false): Promise<boolean> {
      const settings = compactionConfig ?? (forced ? defaults : undefined);
      if (!settings) return false;
      const branch = await log.branch();
      const plan = planCompaction(branch, settings);
      if (!plan) return false;
      const previous = [...branch].reverse().find((entry) => entry.type === "compaction");
      const before = await log.project(plan.firstKeptEntryId);
      const tokensBefore = contextTokens(await log.project());
      const prompt = previous?.type === "compaction" ? fill(prompts.compactUpdate, { previous_summary: previous.summary }) : prompts.compactFirst;
      emit({ type: "compaction_start" });
      let compacted = false;
      try {
        const { text, usage, acted } = await ask(before, prompt);
        if (acted) throw new Error("the model answered the summary request with a tool call; its text is not a summary");
        if (text.trim() === "") return false;
        if (usage) await log.append({ type: "usage", kind: "compaction", usage });
        await log.append({ type: "compaction", summary: text.trim(), firstKeptEntryId: plan.firstKeptEntryId, tokensBefore });
        emit({ type: "compaction", tokensBefore });
        for (const plugin of config.plugins ?? []) {
          try {
            await plugin.afterCompaction?.({ log, env: config.env });
          } catch (error) {
            reportFailure(plugin.name, "afterCompaction", error);
          }
        }
        compacted = true;
        return true;
      } finally {
        emit({ type: "compaction_end", compacted });
      }
    }

    /** A failed compaction must not stop the run; the caller carries on with the full context. */
    async function tryCompact(forced = false): Promise<boolean> {
      try {
        return await compact(forced);
      } catch (error) {
        if (cancelled || isAbort(error)) throw error;
        emit({ type: "plugin", name: "compaction", data: { error: String(error) } });
        return false;
      }
    }

    async function openGoal(): Promise<void> {
      if (!config.goal || currentGoal(await log.branch())) return;
      await startGoal(log, config.goal, fill(prompts.goalStatement, { objective: config.goal.objective }));
    }

    /** Runs when the agent wants to stop. Returns what the run should do next. */
    async function wrapUp(): Promise<"stop" | "continue" | "blocked"> {
      const goal = currentGoal(await log.branch());
      if (goal?.status !== "active") return "stop";
      const { text, usage } = await ask(await log.project(), fill(prompts.goalWrapUp, { objective: goal.objective }));
      if (usage) await log.append({ type: "usage", kind: "goal_check", usage });
      const items = parseChecklist(text);
      const verdict = judgeChecklist(items);
      await log.append({ type: "custom", customType: "goal_check", data: { verdict: verdict.kind, items } });

      if (verdict.kind === "complete") {
        if (goal.verify) {
          const check = await config.env.exec(goal.verify, { signal: controller.signal });
          if (check.exitCode !== 0) {
            await appendMessage(userMessage([{ type: "text", text: fill(prompts.goalVerifyFailed, { output: check.output.slice(-4000) }) }]));
            return "continue";
          }
        }
        await log.append({ type: "goal", goal: { ...goal, status: "complete", humanStreak: 0 } });
        emit({ type: "goal", status: "complete" });
        return "stop";
      }
      if (verdict.kind === "continue") {
        if (goal.humanStreak !== 0) await log.append({ type: "goal", goal: { ...goal, humanStreak: 0 } });
        await appendMessage(userMessage([{ type: "text", text: fill(prompts.goalContinue, { remaining: describeRemaining(verdict.remaining) }) }]));
        return "continue";
      }
      const streak = goal.humanStreak + 1;
      if (streak >= BLOCKED_AFTER) {
        await log.append({ type: "goal", goal: { ...goal, status: "blocked", humanStreak: streak } });
        emit({ type: "goal", status: "blocked" });
        await log.append({ type: "paused", reason: "blocked" });
        emit({ type: "paused", reason: "blocked" });
        return "blocked";
      }
      await log.append({ type: "goal", goal: { ...goal, humanStreak: streak } });
      await appendMessage(userMessage([{ type: "text", text: fill(prompts.goalNeedsHuman, { remaining: describeRemaining(verdict.remaining) }) }]));
      return "continue";
    }

    // ----- the run -----

    async function drive(): Promise<RunResult> {
      emit({ type: "run_start" });
      await syncSystem();
      for (const plugin of config.plugins ?? []) await plugin.prepare?.({ log, env: config.env });
      await recover();
      await openGoal();
      if (runOptions.compact) await tryCompact(true);
      if (input !== undefined) {
        await deliverSignals();
        const message = userMessage(toContent(input));
        await appendMessage(message);
        emit({ type: "message_end", message });
      } else {
        // a host that woke the agent because background work ended has no new input: the notice is the news
        await deliverSignals();
      }

      let overflowRetried = false;
      while (true) {
        if (cancelled) return { reason: "cancelled" };

        for (const text of steered.splice(0)) await appendAndAnnounce(userMessage([{ type: "text", text }]));
        let messages = await log.project();
        if (compactionConfig && shouldCompact(messages, config.llm.model.contextWindow, compactionConfig) && (await tryCompact())) {
          messages = await log.project();
        }
        const last = messages.at(-1);

        if (!last || last.role === "assistant") {
          if (last?.role === "assistant" && !last.content.some((part) => part.type === "tool_call")) {
            const decision = await wrapUp();
            if (decision === "blocked") return { reason: "paused", pause: "blocked" };
            if (decision === "continue") continue;
          }
          const next = queued.shift();
          if (next === undefined) return { reason: "done" };
          await appendAndAnnounce(userMessage([{ type: "text", text: next }]));
          continue;
        }

        if (await deliverSignals()) messages = await log.project();
        emit({ type: "turn_start" });
        let turn: ModelTurn;
        try {
          turn = await callModel(messages);
        } catch (error) {
          if (cancelled || isAbort(error)) return { reason: "cancelled" };
          if (error instanceof ProviderError) {
            if (error.kind === "context_overflow" && !overflowRetried && (await tryCompact())) {
              overflowRetried = true;
              continue;
            }
            const pause = hooks.error(error);
            if (pause) {
              await log.append({ type: "paused", reason: pause });
              emit({ type: "paused", reason: pause });
              return { reason: "paused", pause };
            }
            return { reason: "error", error: error.message, kind: error.kind, ...(error.transport ? { transport: error.transport } : {}) };
          }
          throw error;
        }

        overflowRetried = false;
        if (!turn.announced) emit({ type: "message_start", message: turn.message });
        await appendMessage(turn.message);
        emit({ type: "message_end", message: turn.message });

        await executeCalls(turn.calls);
        for (const call of turn.invalid) {
          if (cancelled) break;
          // shown like any call, so the live view and a replay of the log agree
          const stored = { id: call.id, name: call.name, args: {} };
          const result = errorResult(invalidCallResult(call));
          emit({ type: "tool_start", call: stored });
          await appendMessage(toolMessage(stored, result));
          emit({ type: "tool_end", call: stored, result });
        }
        if (cancelled) {
          await closeOpenCalls(CANCELLED_RESULT);
          return { reason: "cancelled" };
        }

        const outcome = hooks.turnEnd({
          log,
          messages: await log.project(),
          toolCallCount: turn.calls.length + turn.invalid.length,
          totals: usageTotals(await log.branch()),
        });
        for (const message of outcome.append) await appendMessage(message);
        emit({ type: "turn_end" });
        if (outcome.pause) {
          await log.append({ type: "paused", reason: outcome.pause });
          emit({ type: "paused", reason: outcome.pause });
          return { reason: "paused", pause: outcome.pause };
        }
      }
    }

    const result = (async (): Promise<RunResult> => {
      let outcome: RunResult;
      try {
        outcome = await drive();
      } catch (error) {
        // a cancel that reaches a step with no handling of its own (summarising, for one) stops the run; it is a cancel and not a failure
        outcome = cancelled ? { reason: "cancelled" } : { reason: "error", error: error instanceof Error ? error.message : String(error) };
      }
      if (outcome.reason === "cancelled") {
        await closeOpenCalls(CANCELLED_RESULT).catch(() => undefined);
        await noteInterruption().catch(() => undefined);
      }
      emit({ type: "run_end", reason: outcome.reason });
      channel.end();
      failureReporters.delete(reportFailure);
      pluginEmitters.delete(sendPluginEvent);
      finished = true;
      activeLogs.delete(log);
      return outcome;
    })();

    return {
      events: channel.iterable,
      result,
      queue: (text) => void queued.push(text),
      steer: (text) => void steered.push(text),
      cancel: () => {
        cancelled = true;
        controller.abort();
      },
    };
  }

  return {
    run,
    goal: async (log) => currentGoal(await log.branch()),
    setGoal: async (log, goal) => {
      if (activeLogs.has(log)) throw new Error("this log already has an active run");
      await startGoal(log, goal, fill(prompts.goalStatement, { objective: goal.objective }));
    },
    clearGoal: async (log) => {
      if (activeLogs.has(log)) throw new Error("this log already has an active run");
      await endGoal(log);
    },
    context: async (log) => contextStatus(await log.project(), config.llm.model.contextWindow, compactionConfig),
    usage: async (log) => usageTotals(await log.branch()),
    pending: (log) => ({ signals: [...(pendingSignals.get(log) ?? [])], watching: [...(watchedWork.get(log) ?? [])].map((entry) => entry.label) }),
  };
}
