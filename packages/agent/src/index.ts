import { existsSync } from "node:fs";
import { createChatClient } from "@sakura/llm";
import type { ChatCompat, RetryPolicy } from "@sakura/llm";
import { createLocalEnvironment } from "@sakura/env";
import { createKernel } from "@sakura/kernel";
import type { CompactionConfig, ContextStatus, Environment, GoalRecord, LlmClient, Plugin, Prompts, RunHandle, RunOptions, ThinkingLevel, Tool, UsageTotals, UserInput } from "@sakura/kernel";
import { agentsPlugin } from "@sakura/plugin-agents";
import type { AgentDefinition, AgentsPlugin } from "@sakura/plugin-agents";
import { contextPlugin } from "@sakura/plugin-context";
import { CODEMODE_TOOL, codemodePlugin, connectMcp, searchPlugin } from "@sakura/plugin-toolset";
import type { Authorize, McpServerConfig, McpServerStatus } from "@sakura/plugin-toolset";
import { limitsPlugin } from "@sakura/plugin-limits";
import type { LimitsPlugin } from "@sakura/plugin-limits";
import { resiliencePlugin } from "@sakura/plugin-resilience";
import { builtinTools, toolsPlugin } from "@sakura/plugin-tools";
import { createMemoryLog, forkLog, openFileLog } from "@sakura/session";
import type { FileLog, RewindableLog } from "@sakura/session";
import { chargeTo } from "./charge.ts";
import { compose } from "./compose.ts";
import { restrictTools } from "./restrict-tools.ts";
import { buildSystemPrompt } from "./system-prompt.ts";
import { withOwnShell } from "./own-shell.ts";
import { createWaker } from "./wake.ts";
import type { WakeSetting } from "./wake.ts";

type BuiltinToolName = "read" | "write" | "edit" | "bash";

export interface ModelConfig {
  /** Base URL without /chat/completions, for example https://api.deepseek.com */
  baseUrl: string;
  apiKey: string;
  model: string;
  contextWindow: number;
  compat?: Partial<ChatCompat>;
  headers?: Record<string, string>;
  retry?: Partial<RetryPolicy>;
}

export interface AgentConfig {
  /** Best-effort bounded command output for a host's live tool view. The final tool result remains authoritative. */
  onToolOutput?: ((callId: string, output: string) => void) | undefined;
  /** A provider to talk to, or a ready-made client (for tests). */
  model: ModelConfig | LlmClient;
  cwd?: string;
  /**
   * Keep the file tools inside `cwd`: a read, write, edit or list of anything outside it is refused with an error the model sees, however the path is written
   * (absolute, `..`, a link). For an agent with no shell tool this is the whole boundary, and no review is needed. A shell command can still reach anything,
   * so with `bash` use it together with the review plugin. Only for the default local environment: build `createLocalEnvironment(cwd, { confine: true })` yourself
   * for anything else (giving both is an error).
   */
  confine?: boolean;
  /** The tools the model gets: names of the built-in ones (default all four) and tools you wrote. A kind of sub-agent that lists tool names gets only those, whoever registered them. */
  tools?: Array<BuiltinToolName | Tool>;
  /** After this many milliseconds a shell command in the foreground is interrupted and its output so far returned (default 600000, and never more than the run has left). */
  bashSoftTimeoutMs?: number;
  /** How long a command the model starts with `background: true` is watched before it is left to run (default 1000), so that one that fails at once is reported as failed. */
  bashBackgroundGraceMs?: number;
  /** Defaults to corePlugins(). Safety plugins (review, redaction, sub-agents) are never in the default set. May contain bundles and plugins that say what they require; see compose(). */
  plugins?: Plugin[];
  /** Replaces the generated system prompt. */
  system?: string;
  /** Rules added to the generated system prompt, after the built-in ones. Sub-agents get them too. Not used when `system` replaces the prompt. */
  rules?: string[];
  /** Write the conversation to this JSONL file; without it the conversation lives in memory only. */
  sessionFile?: string;
  thinking?: ThinkingLevel;
  maxTokens?: number;
  goal?: { objective: string; verify?: string };
  compaction?: false | Partial<CompactionConfig>;
  prompts?: Partial<Prompts>;
  environment?: Environment;
  now?: () => number;
  /**
   * Wakes the agent by itself. When background work ends (a command started with `background: true`, a background sub-agent) and no run is going,
   * a run is started so the agent hears about it; `onRun` receives each such run (to show its events). While work is still pending and the agent
   * is quiet, it is woken once after `cacheCheckMs` (default 4 minutes, a little under the prompt cache lifetime) to check, and then left alone until something ends.
   * The agent can also ask for it: `bash` takes `wake: true` or `wake: false` for one command, which wins over this setting for that command. With no `wake` here,
   * a command that asked to wake the agent still does, and its run is not shown to anyone (the log has all of it). The check before the cache expires needs this setting.
   * `false`: the agent never starts a run by itself, whatever a command asked for; what ended is told in the next run.
   */
  wake?: WakeSetting | false;
  /**
   * MCP servers, started once when the agent is created (a server that fails is left out and shows in `agent.mcp`). Their tools are named mcp__<server>__<tool>.
   * `expose`: "direct" declares every tool to the model; "search" lists only tool_search and tool_call; "codemode" lists only run_code, a script that can call the
   * tools (each call goes through the review plugin when one is installed). The default is "direct" up to 10 tools and "search" above.
   */
  mcp?: { servers: Record<string, McpServerConfig>; expose?: "direct" | "search" | "codemode"; timeoutMs?: number };
  /** Turns on sub-agents (delegate, agent_view, agent_stop). Off unless this is given. */
  subAgents?: {
    agents?: AgentDefinition[];
    maxRegistered?: number;
    maxRunning?: number;
    /**
     * Plugins (by name) that sub-agents do not get. Every other plugin of the agent is shared with its sub-agents, so review and redaction
     * cannot be bypassed by delegating. Default: agents (no nesting), limits (a sub-agent has its own turn limit), context and tools (a sub-agent starts fresh).
     */
    notInherited?: string[];
    /** Models by name, for sub-agent definitions that name one (`AgentDefinition.model`). A definition whose model is not in the table uses the parent's model. */
    models?: Record<string, ModelConfig | LlmClient>;
  };
}

export interface Agent {
  /**
   * Starts, resumes or follows up. See Kernel.run. `{ compact: true }` compacts the conversation first, whatever its size: `agent.run(undefined, { compact: true })`
   * is "compact now", and the `compaction` event of the run says it was done.
   */
  run(input?: UserInput, options?: RunOptions): RunHandle;
  queue(text: string): void;
  steer(text: string): void;
  cancel(): void;
  log: RewindableLog;
  /** Goes back to an earlier point of the conversation (an entry id from `log.branch()`, or null for the very start); what is said next starts a new branch. */
  rewindTo(entryId: string | null): void;
  /**
   * Writes the conversation up to an earlier point (an entry id from `log.branch()`; left out, up to now) as a new session file, which is a session of
   * its own: open it with `createAgent({ ...config, sessionFile: path })`. This session is not changed, and both can go on. A turn is not cut in two:
   * the results of the tool calls of the last message copied come with it. Fails if the file exists.
   */
  fork(path: string, upTo?: string): Promise<void>;
  /** What is waiting to be told to the agent and which background work it is waiting for. A host can use it to decide whether to start a run. */
  pending(): { signals: string[]; watching: string[] };
  /** The goal of the conversation, as the session file says it is (active, blocked or complete); undefined when there is none. */
  goal(): Promise<GoalRecord | undefined>;
  /** Sets the goal, replacing an earlier one; the next run is checked against it before it may stop. Part of the session, so it survives reopening and fork. Fails while a run is active. */
  setGoal(goal: { objective: string; verify?: string }): Promise<void>;
  /** Ends the goal (it counts as complete). Fails while a run is active. */
  clearGoal(): Promise<void>;
  /** How full the conversation is now: tokens used, the model's window, what is free, and where compaction starts (undefined when it is off). */
  context(): Promise<ContextStatus>;
  /** What the conversation has spent so far (tokens and replies), counted from the log, so it includes earlier runs of the same session file. */
  usage(): Promise<UsageTotals>;
  /** How each MCP server did when the agent was created (for the person running it; the model is not told). Empty without `mcp`. */
  mcp: Record<string, McpServerStatus>;
  /** Stops the sub-agents that work now and resolves when they have ended. Their conversations are kept. Cancelling a run does not do it: a background sub-agent goes on. */
  stopSubAgents(): Promise<void>;
  /** Cancels the run that is going, stops the sub-agents, and releases the session file lock. Nothing is asked of a model or written after it. */
  close(): Promise<void>;
}

/** The plugins every agent gets unless the caller passes its own list: project instructions (AGENTS.md), long tool output saved to files, resilience (replies that were cut off or came back empty are asked again), and limits (unlimited until configured). */
export function corePlugins(): Plugin[] {
  return [contextPlugin(), toolsPlugin(), resiliencePlugin(), limitsPlugin()];
}

/** The plugins (by name) that sub-agents do not get by default: a list of your own usually adds to it. */
export const NOT_INHERITED: readonly string[] = ["agents", "limits", "context", "tools"];

const SUB_AGENT_NOTE =
  "You are a sub-agent working for another agent. Do the task you are given completely, then finish with a clear written report of what you did and found. That report is the only thing that goes back to the agent that asked.";

const isClient = (model: AgentConfig["model"]): model is LlmClient => "stream" in model;

export async function createAgent(config: AgentConfig): Promise<Agent> {
  const cwd = config.cwd ?? process.cwd();
  if (config.confine && config.environment) throw new Error("confine applies to the default local environment; for your own environment build it with createLocalEnvironment(cwd, { confine: true })");
  const env = config.environment ?? createLocalEnvironment(cwd, config.confine ? { confine: true } : {});
  const connection = config.mcp ? await connectMcp(config.mcp.servers, config.mcp.timeoutMs !== undefined ? { timeoutMs: config.mcp.timeoutMs } : {}) : undefined;
  try {
    return await assemble(config, env, connection);
  } catch (error) {
    // nothing is left running when the agent cannot be made: the MCP servers stop, and an environment made here is closed (one the caller gave stays the caller's)
    await connection?.close().catch(() => undefined);
    if (!config.environment) await env.dispose().catch(() => undefined);
    throw error;
  }
}

async function assemble(config: AgentConfig, env: Environment, connection: Awaited<ReturnType<typeof connectMcp>> | undefined): Promise<Agent> {
  const mcpTools = connection?.tools ?? [];
  const expose = config.mcp?.expose ?? (mcpTools.length > 10 ? "search" : "direct");
  // the time that is left for the run comes from the limits plugin, looked up when a command starts (the plugins are composed below)
  const limits = () => plugins.find((plugin) => plugin.name === "limits") as Partial<LimitsPlugin> | undefined;
  const remainingMs = (): number | undefined => limits()?.remainingMs?.();
  const bashOptions = {
    remainingMs,
    ...(config.wake === false ? { wake: false as const } : {}),
    ...(config.bashSoftTimeoutMs !== undefined ? { softTimeoutMs: config.bashSoftTimeoutMs } : {}),
    ...(config.bashBackgroundGraceMs !== undefined ? { backgroundGraceMs: config.bashBackgroundGraceMs } : {}),
  };
  const toolsWith = (onOutput: AgentConfig["onToolOutput"]) =>
    (config.tools ?? ["read", "write", "edit", "bash"]).map((entry) => (typeof entry === "string" ? builtinTools([entry], { bash: { ...bashOptions, onOutput } })[0]! : entry));
  const tools = toolsWith(config.onToolOutput);
  // call ids are unique in one conversation only: the output of a sub-agent's command would show under a command of the agent
  const childTools = toolsWith(undefined);
  const declared = expose === "direct" ? [...tools, ...mcpTools] : tools;
  const clientFor = (model: ModelConfig | LlmClient): LlmClient =>
    isClient(model)
      ? model
      : createChatClient({
          baseUrl: model.baseUrl,
          apiKey: model.apiKey,
          model: model.model,
          contextWindow: model.contextWindow,
          ...(model.compat ? { compat: model.compat } : {}),
          ...(model.headers ? { headers: model.headers } : {}),
          ...(model.retry ? { retry: model.retry } : {}),
          // an image path that a tool returned is a path in the environment, which may be another machine
          resolveImage: async (ref, mediaType) => `data:${mediaType};base64,${Buffer.from(await env.readFile(ref)).toString("base64")}`,
        });
  const llm = clientFor(config.model);
  const thinkingModel = !isClient(config.model) && config.model.compat?.thinkingFormat !== undefined && config.model.compat.thinkingFormat !== "none";
  const thinking = config.thinking ?? (thinkingModel ? "medium" : undefined);

  const system =
    config.system ??
    buildSystemPrompt({
      tools,
      cwd: env.cwd,
      platform: process.platform,
      ...(env.description !== undefined ? { description: env.description } : {}),
      ...(config.rules ? { rules: config.rules } : {}),
    });
  // bundles are opened and a plugin that appears twice is installed once; a missing requirement, a cycle or two plugins with one name fail here, before anything runs
  const plugins = compose(config.plugins ?? corePlugins());
  const notInherited = new Set(config.subAgents?.notInherited ?? NOT_INHERITED);
  const inherited = plugins.filter((plugin) => !notInherited.has(plugin.name));
  if (mcpTools.length > 0 && expose === "search") plugins.push(searchPlugin({ catalog: mcpTools }));
  // a plugin that offers `authorize` (the review plugin does) is asked before each call a script makes, because those calls do not pass the loop's hooks
  const reviewer = plugins.find((plugin) => typeof (plugin as { authorize?: unknown }).authorize === "function") as { authorize?: Authorize; exempt?: (toolName: string) => void } | undefined;
  const authorize = reviewer?.authorize;
  if (mcpTools.length > 0 && expose === "codemode") {
    plugins.push(codemodePlugin({ catalog: mcpTools, ...(authorize ? { authorize } : {}) }));
    // every call a script makes is reviewed one by one, so the script as a whole is not reviewed again
    reviewer?.exempt?.(CODEMODE_TOOL);
  }
  const childLogs: Promise<FileLog>[] = [];
  let subAgents: AgentsPlugin | undefined;
  const childModels = new Map(Object.entries(config.subAgents?.models ?? {}).map(([name, model]) => [name, clientFor(model)]));
  if (config.subAgents) {
    const childLogDirectory = config.sessionFile?.replace(/\.jsonl$/, "") ?? undefined;
    const childFile = (id: string) => (childLogDirectory ? `${childLogDirectory}/agents/${id}.jsonl` : undefined);
    subAgents = agentsPlugin({
      ...(({ models: _models, notInherited: _notInherited, ...rest }) => rest)(config.subAgents),
      remainingMs,
      logPath: childFile,
      createChild: ({ definition, parent, maxTurns, model }) => {
        const account = chargeTo(
          parent,
          (log) => kernel.usage(log),
          (totals) => limits()?.spent?.(totals) ?? false,
        );
        // the limit is for each task it is given, so a second one starts with all of its turns
        const turns = maxTurns !== undefined ? limitsPlugin({ maxTurns }) : undefined;
        const perTask: Plugin | undefined = turns && {
          name: "turns-per-task",
          prepare: async ({ log }) => turns.update({ maxTurns: (await kernel.usage(log)).turns + maxTurns! }),
          setup: () => undefined,
        };
        const child = createKernel({
          llm: (model !== undefined && childModels.get(model)) || llm,
          env: withOwnShell(env),
          system: `${definition.systemPrompt ?? system}\n\n${SUB_AGENT_NOTE}`,
          tools: definition.tools ? childTools.filter((tool) => definition.tools?.includes(tool.name)) : childTools,
          plugins: [...(definition.tools ? restrictTools(inherited, definition.tools) : inherited), ...(turns && perTask ? [perTask, turns] : []), account.plugin],
          ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
          ...(thinking !== undefined ? { thinking } : {}),
          ...(config.compaction !== undefined ? { compaction: config.compaction } : {}),
        });
        return account.follow(child);
      },
      ...(childLogDirectory
        ? {
            openLog: async (id: string) => {
              const file = childFile(id)!;
              if (existsSync(file)) return undefined; // of an earlier time this session was open
              const log = openFileLog(file, { cwd: env.cwd });
              childLogs.push(log);
              return log;
            },
            reopenLog: async (id: string) => {
              const file = childFile(id)!;
              if (!existsSync(file)) return undefined;
              const log = openFileLog(file, { cwd: env.cwd });
              childLogs.push(log);
              return log;
            },
          }
        : {}),
    });
    plugins.push(subAgents);
  }

  const kernel = createKernel({
    llm,
    env,
    system,
    tools: declared,
    plugins,
    ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(config.now ? { now: config.now } : {}),
    onSignal: (_log, _text, options) => waker.signalled(options),
    ...(config.compaction !== undefined ? { compaction: config.compaction } : {}),
    ...(config.goal ? { goal: config.goal } : {}),
    ...(config.prompts ? { prompts: config.prompts } : {}),
  });

  const fileLog: FileLog | undefined = config.sessionFile ? await openFileLog(config.sessionFile, { cwd: env.cwd }) : undefined;
  const log: RewindableLog = fileLog ?? createMemoryLog();
  let active: RunHandle | undefined;
  const waker = createWaker({
    setting: config.wake,
    pending: () => kernel.pending(log),
    start: (input) => start(input),
    busy: () => active !== undefined,
  });

  function start(input: UserInput | undefined, options?: RunOptions): RunHandle {
    waker.started();
    const handle = kernel.run(log, input, options);
    active = handle;
    const ended = (cancelled: boolean) => {
      if (active === handle) active = undefined;
      waker.ended(cancelled);
    };
    void handle.result.then(
      (result) => ended(result.reason === "cancelled"),
      () => ended(false),
    );
    return handle;
  }

  return {
    log,
    mcp: connection?.status ?? {},
    rewindTo: (entryId) => log.rewindTo(entryId),
    fork: async (path, upTo) => {
      await forkLog(log, path, { cwd: env.cwd, ...(upTo !== undefined ? { upTo } : {}), ...(fileLog ? { sessionId: fileLog.header.id } : {}) });
    },
    pending: () => kernel.pending(log),
    goal: () => kernel.goal(log),
    setGoal: (goal) => kernel.setGoal(log, goal),
    clearGoal: () => kernel.clearGoal(log),
    context: () => kernel.context(log),
    usage: () => kernel.usage(log),
    run: (input, options) => start(input, options),
    queue: (text) => active?.queue(text),
    steer: (text) => active?.steer(text),
    cancel: () => active?.cancel(),
    stopSubAgents: async () => subAgents?.stopAll(),
    close: async () => {
      waker.close();
      // first what is working, then what it works with
      const last = active;
      last?.cancel();
      await last?.result;
      await subAgents?.close();
      await connection?.close();
      await env.dispose(); // stops the commands the session is waiting for; commands in the background are left running (the environment decides)
      for (const opened of await Promise.allSettled(childLogs)) if (opened.status === "fulfilled") await opened.value.close();
      await fileLog?.close();
    },
  };
}

export { buildSystemPrompt } from "./system-prompt.ts";
export { bundle, compose, CompositionError } from "./compose.ts";
export type { Composable } from "./compose.ts";
