import type { Content, Log, Plugin, RunHandle, RunResult, Tool, ToolResult, UserInput } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { renderChild, summarize } from "./view.ts";
import type { ChildStatus } from "./view.ts";

export interface AgentDefinition {
  name: string;
  description: string;
  systemPrompt?: string;
  /** Names of the tools this kind of sub-agent may use. Default: the same as its parent. */
  tools?: string[];
  model?: string;
  maxTurns?: number;
}

/** What a sub-agent runs on. The assembler builds it; sub-agents do not get the `agents` plugin unless it says so. */
export interface ChildKernel {
  run(log: Log, input?: UserInput): RunHandle;
}

export interface AgentsOptions {
  /** `parent` is the conversation that delegates. */
  createChild(request: { definition: AgentDefinition; parent: Log; model?: string; maxTurns?: number }): ChildKernel;
  /** Where a sub-agent's conversation is kept, new and empty; undefined when the id is taken (by an earlier session), and the next one is tried. Default: in memory. */
  openLog?(id: string): Promise<Log | undefined>;
  /** The conversation of a sub-agent from an earlier time this session was open, to go on with; undefined when there is none with this id. */
  reopenLog?(id: string): Promise<Log | undefined>;
  /** The file of that conversation: the agent is told, when its tools can read it. */
  logPath?(id: string): string | undefined;
  /** Milliseconds the agent's run has left, if it is limited: it waits for a sub-agent no longer than that. */
  remainingMs?(): number | undefined;
  agents?: AgentDefinition[];
  /** How many sub-agents may exist in total. Default 20. */
  maxRegistered?: number;
  /** How many may run at the same time. Default 8. */
  maxRunning?: number;
}

export interface AgentsPlugin extends Plugin {
  /** Stops the sub-agents that work now and resolves when they have ended. */
  stopAll(): Promise<void>;
  /** Stops every sub-agent and resolves when they have ended; none starts after it. */
  close(): Promise<void>;
}

const GENERAL: AgentDefinition = { name: "general", description: "A general-purpose sub-agent with the same tools as you. Give it a self-contained task." };

interface Child {
  id: string;
  definition: AgentDefinition;
  kernel: ChildKernel;
  log: Log;
  status: ChildStatus;
  handle?: RunHandle;
  done: Promise<RunResult>;
  note: string;
  /** The last thing it said for the task it was given last: its report. */
  answer: string;
  /** Messages sent while it works that it has not been given yet. */
  unread: string[];
  /** Asked to stop, so what is unread does not start it again. */
  stopped: boolean;
}

/** The longest a timer can be set to. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const text = (value: string, isError = false): ToolResult => ({ content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });
const contentText = (content: Content[]) =>
  content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();

/** What the kernel writes in place of a reply when a run is cancelled: not an answer of the sub-agent. */
const INTERRUPTED_NOTE = "[The user interrupted this request before it was answered.]";

const NO_ANSWER = "(the sub-agent gave no written answer)";

const DELEGATE_DESCRIPTION = `Hand a self-contained task to a sub-agent that works in its own fresh context and report back. It starts knowing nothing about this conversation, so put everything it needs into the message.

When to delegate: the task is large or noisy (searching many files, running long investigations, reading lots of output) and you only need its conclusion; or several independent pieces can be done at the same time (use background: true; the report of each comes to you when it ends).

When to do it yourself: the task is small, needs your full context, depends on a decision you have not made yet, or you would spend longer explaining it than doing it. Do not delegate the thing you are blocked on right now.

How to design the subtask: state the goal and what "done" looks like, name the files or areas to look at, say what must not be touched, and say what to report. Give each sub-agent a different, non-overlapping piece. Include the rules it must follow; it does not see yours. To continue with a sub-agent you already have, pass its id in "to" instead of starting a new one.

To correct the course of a sub-agent that is working, send it a message the same way: it reads it before its next step. Use agent_stop only when the work itself is no longer wanted.

While background sub-agents work, you can go on with your own part. A sub-agent answers by ending, and its report then comes to you by itself. That report can fail to come: a sub-agent can hang and never end. agent_view shows what one is doing now; with wait_seconds it returns when the sub-agent ends, or after that time. A report is what the sub-agent says it did: check what matters (run the test, read the file) before you build on it.`;

/**
 * Optional sub-agents: delegate, agent_view, agent_stop. Sub-agents start with a fresh context, cannot start
 * sub-agents of their own unless their kernel says so, and are limited in number. Not in the default set.
 */
export function agentsPlugin(options: AgentsOptions): AgentsPlugin {
  const definitions = [GENERAL, ...(options.agents ?? [])];
  const maxRegistered = options.maxRegistered ?? 20;
  const maxRunning = options.maxRunning ?? 8;
  const openLog = options.openLog ?? (async () => createMemoryLog());
  const registries = new WeakMap<Log, Map<string, Child>>();
  const working = new Set<Child>();
  let counter = 0;
  let closed = false;

  const registryFor = (log: Log): Map<string, Child> => {
    const existing = registries.get(log);
    if (existing) return existing;
    const created = new Map<string, Child>();
    registries.set(log, created);
    return created;
  };
  const running = (registry: Map<string, Child>) => [...registry.values()].filter((child) => child.status === "running").length;

  const reopening = new Map<string, Promise<Child | undefined>>();
  /** The sub-agent with this id, also one from before the session was reopened. Two calls at once open it once. */
  async function find(log: Log, id: string): Promise<Child | undefined> {
    const known = registryFor(log).get(id);
    if (known || !options.reopenLog) return known;
    const pending = reopening.get(id) ?? reopen(log, id).finally(() => reopening.delete(id));
    reopening.set(id, pending);
    return pending;
  }
  async function reopen(log: Log, id: string): Promise<Child | undefined> {
    const definition = definitions.find(({ name }) => id.startsWith(`${name}-`) && /^\d+$/.test(id.slice(name.length + 1)));
    const childLog = definition && !closed ? await options.reopenLog?.(id) : undefined;
    if (!definition || !childLog) return undefined;
    return register(log, id, definition, childLog, definition.maxTurns);
  }
  function register(log: Log, id: string, definition: AgentDefinition, childLog: Log, maxTurns: number | undefined): Child {
    const kernel = options.createChild({ definition, parent: log, ...(definition.model ? { model: definition.model } : {}), ...(maxTurns !== undefined ? { maxTurns } : {}) });
    const child: Child = { id, definition, kernel, log: childLog, status: "idle", done: Promise.resolve({ reason: "done" }), note: "", answer: NO_ANSWER, unread: [], stopped: false };
    registryFor(log).set(id, child);
    return child;
  }

  function stop(child: Child): void {
    child.stopped = true;
    child.handle?.cancel();
  }

  function start(child: Child, input: string): void {
    child.status = "running";
    child.note = "";
    child.answer = NO_ANSWER; // what it said for an earlier task is not the report of this one
    child.stopped = false;
    working.add(child);
    child.done = work(child, input);
  }

  /** Runs the sub-agent to its end, and again when a message came too late for the run to see it. Never rejects. */
  async function work(child: Child, input: string): Promise<RunResult> {
    let result: RunResult;
    let next: string | undefined = input;
    do {
      try {
        const handle = child.kernel.run(child.log, next);
        child.handle = handle;
        const followed = follow(child, handle);
        result = await handle.result;
        await followed; // the last events may come after the result
      } catch (error) {
        result = { reason: "error", error: error instanceof Error ? error.message : String(error) };
      }
      next = result.reason === "done" && !child.stopped && child.unread.length > 0 ? child.unread.splice(0).join("\n\n") : undefined;
    } while (next !== undefined);
    child.status = result.reason === "done" ? "idle" : result.reason === "cancelled" ? "stopped" : "failed";
    const missed = child.unread.splice(0).length > 0 ? "your last message was not seen" : "";
    child.note = [result.reason === "paused" ? `paused (${result.pause})` : (result.error ?? ""), missed].filter(Boolean).join("; ");
    working.delete(child);
    return result;
  }

  /** Follows the events of a run: keeps the last answer, and strikes out the messages the sub-agent was given. */
  async function follow(child: Child, handle: RunHandle): Promise<void> {
    let started = false;
    for await (const event of handle.events) {
      if (event.type !== "message_end") continue;
      if (event.message.role === "assistant") {
        const said = contentText(event.message.content);
        if (said && said !== INTERRUPTED_NOTE) child.answer = said;
      }
      if (event.message.role !== "user") continue;
      const at = started ? child.unread.indexOf(contentText(event.message.content)) : -1; // the first one is what the run was started with
      started = true;
      if (at >= 0) child.unread.splice(at, 1);
    }
  }

  const delegate: Tool = {
    name: "delegate",
    description: DELEGATE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "The task, with everything the sub-agent needs to know" },
        agent: { type: "string", description: `Kind of sub-agent. One of: ${definitions.map((definition) => `${definition.name} (${definition.description})`).join("; ")}` },
        to: {
          type: "string",
          description: "Id of an existing sub-agent to give a message instead of starting a new one: one that is working reads it before its next step, one that has finished goes on with it",
        },
        background: { type: "boolean", description: "Start it and return at once; its report comes to you when it ends" },
        max_turns: { type: "integer", description: "Stop a new sub-agent after this many model turns; it has as many again for each later task" },
      },
      required: ["message"],
    },
    effect: "exec",
    replay: "never",
    async execute(args, { log, env, signal, watch }) {
      const input = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
      if (typeof input.message !== "string" || input.message.trim() === "") return text("'message' must be a non-empty string.", true);
      const registry = registryFor(log);

      let child: Child | undefined;
      if (typeof input.to === "string") {
        if (input.max_turns !== undefined) return text("max_turns is set when a sub-agent is started; leave it out with 'to' (it has the same number again for each task).", true);
        child = await find(log, input.to);
        if (closed) return text("The session is closing.", true);
        if (!child) return text(`There is no sub-agent with id '${input.to}'. Use agent_view with no id to list them.`, true);
        if (child.status === "running") {
          child.unread.push(input.message.trim());
          child.handle?.steer(input.message);
          return text(`Sub-agent ${child.id} is still working; it reads your message before its next step.`);
        }
        if (signal.aborted) return text(`Sub-agent ${child.id} was cancelled before starting.`, true);
        if (running(registry) >= maxRunning) return text(`Too many sub-agents are running (${maxRunning}). Wait for one to finish or stop one.`, true);
        start(child, input.message);
      } else {
        const name = typeof input.agent === "string" ? input.agent : GENERAL.name;
        const definition = definitions.find((candidate) => candidate.name === name);
        if (!definition) return text(`Unknown kind of sub-agent '${name}'. Available: ${definitions.map((candidate) => candidate.name).join(", ")}.`, true);
        if (signal.aborted) return text("Cancelled before sub-agent started.", true);
        if (registry.size >= maxRegistered) return text(`There are already ${maxRegistered} sub-agents. Reuse one with "to", or stop ones you no longer need.`, true);
        if (running(registry) >= maxRunning) return text(`Too many sub-agents are running (${maxRunning}). Wait for one to finish or stop one.`, true);
        const maxTurns = typeof input.max_turns === "number" ? input.max_turns : definition.maxTurns;
        let id: string;
        let childLog: Log | undefined;
        do {
          id = `${definition.name}-${++counter}`;
          childLog = await openLog(id);
        } while (!childLog);
        // Re-check after await: concurrent delegates may have filled the slots, or the run may have been cancelled (then nothing starts, in the background either).
        if (signal.aborted) return text("Cancelled before sub-agent started.", true);
        if (registry.size >= maxRegistered) return text(`There are already ${maxRegistered} sub-agents. Reuse one with "to", or stop ones you no longer need.`, true);
        if (running(registry) >= maxRunning) return text(`Too many sub-agents are running (${maxRunning}). Wait for one to finish or stop one.`, true);
        if (closed) return text("The session is closing.", true);
        child = register(log, id, definition, childLog, maxTurns);
        start(child, input.message);
      }

      const path = options.logPath?.(child.id);
      const readable = path !== undefined && (await env.stat(path).catch(() => undefined))?.isFile; // not on another machine, nor outside a confined directory
      const kept = readable ? ` Its whole conversation is in ${path} (one JSON object per line; agent_view is shorter).` : "";
      if (input.background === true) {
        // the end of a sub-agent is its message to the parent: the report comes with it, and the parent need not poll
        const ended = watch(`sub-agent ${child.id}`);
        const started = child;
        void started.done.then(() => {
          const how = started.status === "idle" ? "finished its work" : `ended (${started.status}${started.note ? `: ${started.note}` : ""})`;
          ended(`Sub-agent ${started.id} ${how}. Its report:\n\n${started.answer}`);
        });
        return text(`Started sub-agent ${child.id} in the background. Continue with your own work; its report comes to you when it ends.${kept}`);
      }
      const waited = child;
      const onAbort = () => stop(waited); // a cancelled parent stops the sub-agent it is waiting for
      const left = options.remainingMs?.();
      let late = false;
      const timer =
        left === undefined
          ? undefined
          : setTimeout(
              () => {
                late = true;
                stop(waited);
              },
              Math.min(left, MAX_TIMER_MS),
            );
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      const result = await child.done;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (late) child.note = "your time limit was reached";
      const ending = result.reason === "done" ? "" : `\n\n[The sub-agent ended early: ${child.note || result.reason}]`;
      return text(`Sub-agent ${child.id} finished.${kept}\n\n${child.answer}${ending}`, result.reason === "error");
    },
  };

  /** Waits until the first of these sub-agents has ended, at most `seconds`, and not longer than the agent has left. */
  async function waitFor(children: Child[], seconds: unknown, signal: AbortSignal): Promise<void> {
    if (typeof seconds !== "number" || !(seconds > 0) || children.length === 0 || signal.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.min(seconds * 1000, options.remainingMs?.() ?? MAX_TIMER_MS, MAX_TIMER_MS));
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    await Promise.race([enough, ...children.map((child) => child.done)]);
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }

  const agentView: Tool = {
    name: "agent_view",
    description:
      "Look at a sub-agent: its status and its latest steps, shown as short readable lines. With no id it lists all sub-agents. " +
      "Use wait_seconds to wait for a running one to finish before looking (with no id: for the first of them to finish). Reasoning blocks are hidden unless thinking is true.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Sub-agent id; leave out to list all" },
        last: { type: "integer", description: "How many of the latest steps to show (default 10)" },
        thinking: { type: "boolean", description: "Also show reasoning (default false)" },
        wait_seconds: { type: "number", description: "Wait up to this long for the sub-agent to finish first" },
      },
    },
    effect: "read",
    async execute(args, { log, signal }) {
      const input = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
      const registry = registryFor(log);
      if (typeof input.id !== "string") {
        if (registry.size === 0) return text("There are no sub-agents.");
        const atWork = [...registry.values()].filter((child) => child.status === "running");
        await waitFor(atWork, input.wait_seconds, signal);
        const lines: string[] = [];
        for (const child of registry.values()) {
          const summary = summarize(child.id, child.definition.name, child.status, await child.log.branch());
          lines.push(`${summary.id} (${summary.name}): ${summary.status}, ${summary.turns} turns, ${summary.tokens} tokens`);
        }
        return text(lines.join("\n"));
      }
      const child = await find(log, input.id);
      if (!child) return text(`There is no sub-agent with id '${input.id}'.`, true);
      if (child.status === "running") await waitFor([child], input.wait_seconds, signal);
      const entries = await child.log.branch();
      const body = renderChild(summarize(child.id, child.definition.name, child.status, entries), entries, {
        last: typeof input.last === "number" && input.last > 0 ? Math.floor(input.last) : 10,
        thinking: input.thinking === true,
      });
      return text(child.note ? `${body}\nnote: ${child.note}` : body);
    },
  };

  const agentStop: Tool = {
    name: "agent_stop",
    description: "Stop a running sub-agent. Its conversation is kept, so you can still look at it or give it a follow-up with delegate.",
    parameters: { type: "object", properties: { id: { type: "string", description: "Sub-agent id" } }, required: ["id"] },
    effect: "exec",
    async execute(args, { log }) {
      const id = (args as { id?: unknown } | null)?.id;
      if (typeof id !== "string") return text("'id' must be a string.", true);
      const child = registryFor(log).get(id);
      if (!child) return text(`There is no sub-agent with id '${id}'.`, true);
      if (child.status !== "running") return text(`Sub-agent ${id} is not running (${child.status}).`);
      stop(child);
      await child.done;
      return text(`Stopped sub-agent ${id}.`);
    },
  };

  async function stopAll(): Promise<void> {
    const ending = [...working];
    for (const child of ending) stop(child);
    await Promise.all(ending.map((child) => child.done));
  }

  return {
    name: "agents",
    compensates: "one conversation cannot hold every large side task without filling its context",
    setup(api) {
      api.registerTool(delegate);
      api.registerTool(agentView);
      api.registerTool(agentStop);
    },
    stopAll,
    async close() {
      closed = true;
      await stopAll();
    },
  };
}
