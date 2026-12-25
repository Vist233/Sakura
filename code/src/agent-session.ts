// Creating and closing a framework agent for one choice of provider, model, permissions and session file.
// Switching the provider or the permissions means closing this and opening another on the same session file.
import { mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { tasksDirectory } from "./background-tasks.ts";
import { openBrowser } from "./browser.ts";
import { BrowserPackageMissing } from "./browser.ts";
import type { BrowserKeeper, BrowserPackage } from "./browser.ts";
import { buildGuards } from "./permissions.ts";
import type { PermissionName } from "./permissions.ts";
import type { RequestApproval } from "./manual-approval.ts";
import { ConfigError, configDirectory } from "./config.ts";
import type { Settings } from "./config.ts";
import { allProviders, buildModelConfig, providerThinkingLevels } from "./providers.ts";
import { createSessionStore } from "./session-store.ts";
import { UNLIMITED, waitForSubAgents } from "./sub-agents.ts";
import { resolveThinkingLevel } from "./thinking.ts";
import { TOOL_OUTPUT } from "./output-preview.ts";
import { createToolOutputObserver } from "./tool-output.ts";
import {
  corePlugins,
  createAgent,
  createChatClient,
  createLocalEnvironment,
  createMemoryConsolidator,
  createUnreadSessions,
  limitsPlugin,
  memoryPlugin,
  NOT_INHERITED,
  projectMemoryKey,
  redactionPlugin,
  skillsPlugin,
} from "./framework.ts";
import type { Agent, AgentConfig, Environment, LlmClient, MemoryPlugin, ModelConfig, Plugin, RedactionPlugin, ThinkingLevel, UnreadSessions } from "./framework.ts";

/** Holds the redaction of a conversation while its session is reopened: what was sent hidden is sent the same again. In memory only. */
export interface RedactionKeeper {
  current?: RedactionPlugin;
}

export interface AgentSessionRequest {
  settings: Settings;
  provider: string;
  model?: string | undefined;
  sessionId: string;
  /** See `ModelRequest.keyOptional`. */
  keyOptional?: boolean;
  sessionFile: string;
  /** Where the tools start. Nothing is restricted to it: the agent may go anywhere. */
  cwd: string;
  permissions: PermissionName;
  requestApproval?: RequestApproval | undefined;
  redaction: boolean;
  /** One for each conversation, given again each time its session is reopened. */
  redactionKeeper?: RedactionKeeper;
  thinking?: ThinkingLevel | undefined;
  maxTokens?: number | undefined;
  /** Seconds one run may take (the limits plugin: notes to the model, a request to finish, the cap on commands, then a pause). */
  timeLimitSeconds?: number | undefined;
  env: Record<string, string | undefined>;
  /** Ready-made clients instead of a provider (tests, and the scripted model of the end-to-end test). */
  clients?: { agent: LlmClient; reviewer?: LlmClient };
  /** Where the tools run, when it is not this machine. Called each time a session is opened; the environment is closed with the session. */
  makeEnvironment?: (() => Promise<Environment>) | undefined;
  /** Where the browser tool comes from, when it is not the installed package (tests). */
  loadBrowser?: () => Promise<BrowserPackage>;
  /** Holds the browser between sessions: it is opened once and stays open until the keeper closes it (the session then does not). */
  browserKeeper?: BrowserKeeper | undefined;
  /** Plugins added after the built-in ones (the ACP front end observes tool calls with one). */
  extraPlugins?: Plugin[];
  /** Told once for every automatic retry of a model request (the reason is the provider's own error text, never the request). */
  onRetry?: (message: string) => void;
  /** A warning for the person that comes from outside a run (a failed background memory consolidation). */
  onNotice?: (message: string) => void;
}

export interface AgentSession {
  agent: Agent;
  provider: string;
  model: string;
  contextWindow: number;
  thinking: ThinkingLevel | undefined;
  permissions: PermissionName;
  redaction: boolean;
  browser: boolean;
  sessionId: string;
  close(): Promise<void>;
}

/** A command the model runs in the foreground is interrupted after this long (the SDK default is 10 minutes). */
const BASH_FOREGROUND_LIMIT_MS = 15 * 60_000;

const CONSOLIDATION = "memory-auto-consolidate";

const MARKDOWN_RULE = "Write your replies in Markdown: short paragraphs, lists where they help, and fenced code blocks with a language tag for code and commands.";

export async function openAgentSession(request: AgentSessionRequest): Promise<AgentSession> {
  const modelConfig: ModelConfig | undefined = request.clients ? undefined : modelForSession(request);
  // a level this model does not offer (from the config, or saved with a session on another model) becomes the nearest one it has
  const levels = providerThinkingLevels(allProviders(request.settings)[request.provider]);
  const thinking = modelConfig ? resolveThinkingLevel(levels, request.thinking) : request.thinking;
  const agentClient = request.clients?.agent ?? createChatClient(modelConfig!);
  const reviewClient = request.clients?.reviewer ?? agentClient;
  const keeper = request.redactionKeeper ?? {};
  if (request.redaction) keeper.current ??= redactionPlugin();
  if (keeper.current) keeper.current.on = request.redaction;
  const guards = buildGuards({ permissions: request.permissions, redaction: keeper.current, reviewLlm: reviewClient, requestApproval: request.requestApproval });

  if (request.settings.sandbox && request.makeEnvironment) throw new ConfigError("--sandbox applies to this machine only and cannot be combined with --ssh or --docker");
  if (request.settings.sandbox && Object.keys(request.settings.mcpServers).length > 0)
    throw new ConfigError("--sandbox cannot be combined with MCP servers (stdio MCP processes run outside the OS sandbox)");
  if (guards.tools !== undefined && request.settings.browserAsked)
    throw new ConfigError("the browser is not in this permission preset (it names its own tools); use another preset or leave out --browser");
  const browser = guards.tools === undefined ? await browserFor(request) : undefined; // a preset that names its tools has only those
  const kept = request.browserKeeper !== undefined; // a kept browser is not the session's to close
  const letGo = async () => {
    if (!kept) await browser?.close();
  };
  let environment: Awaited<ReturnType<NonNullable<AgentSessionRequest["makeEnvironment"]>>> | undefined;
  try {
    // the commands of this machine keep their files, and their tasks that outlive the session, in the directory of the conversation
    environment = request.makeEnvironment
      ? await request.makeEnvironment()
      : createLocalEnvironment(request.cwd, {
          jobsDir: tasksDirectory(request.sessionId),
          ...(request.settings.sandbox ? { sandbox: { allowNetwork: request.settings.sandboxNetwork, extraDeniedReadDirs: [configDirectory(request.env, homedir())] } } : {}),
        });
  } catch (error) {
    await letGo();
    throw error;
  }
  const output = createToolOutputObserver();
  const consolidationAbort = new AbortController();
  let inFlightConsolidation: Promise<unknown> | undefined;
  let agentRef: Agent | undefined;
  let memory: ProjectMemory | undefined;
  let skills: Plugin | undefined;
  try {
    memory = await defaultMemoryPlugin(request, guards.reviewClient, () => agentRef, consolidationAbort.signal);
    skills = defaultSkillsPlugin(request);
  } catch (error) {
    await environment?.dispose();
    await letGo();
    throw error;
  }
  const autoConsolidate = memory
    ? autoConsolidationPlugin(
        memory,
        request,
        consolidationAbort.signal,
        (p) => {
          inFlightConsolidation = p;
        },
        () => agentRef,
      )
    : undefined;
  const limits = request.timeLimitSeconds === undefined ? undefined : limitsPlugin({ maxRunSeconds: request.timeLimitSeconds });
  // these follow the conversation the person sees: given to a sub-agent too, they would report its events there, or lose the agent's own
  const wait = waitForSubAgents();
  const ofThisConversation = [wait.plugin.name, TOOL_OUTPUT, CONSOLIDATION, ...(request.extraPlugins ?? []).map((plugin) => plugin.name)];
  const config: AgentConfig = {
    model: modelConfig ?? agentClient,
    ...(environment ? { environment } : {}),
    cwd: request.cwd,
    sessionFile: request.sessionFile,
    plugins: [
      ...corePlugins().map((plugin) => (plugin.name === "limits" ? (limits ?? plugin) : plugin)),
      memory?.plugin ?? withdrawIndex("memory_index"),
      ...(autoConsolidate ? [autoConsolidate] : []),
      skills ?? withdrawIndex("skills_index"),
      ...(browser ? [browser.plugin] : []),
      ...guards.plugins,
      output.plugin,
      wait.plugin,
      ...(request.extraPlugins ?? []),
    ],
    onToolOutput: output.observe,
    bashSoftTimeoutMs: BASH_FOREGROUND_LIMIT_MS,
    rules: [MARKDOWN_RULE],
    // nothing starts by itself where nobody would see it: what ended is told in the run that is going, or in the next one
    wake: false,
    // a preset that names its tools has only those
    ...(guards.tools ? { tools: guards.tools } : { subAgents: { ...UNLIMITED, notInherited: [...NOT_INHERITED, ...ofThisConversation] } }),
    ...(thinking ? { thinking } : {}),
    ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
    ...(Object.keys(request.settings.mcpServers).length > 0 ? { mcp: { servers: request.settings.mcpServers } } : {}),
  };
  let agent: Agent;
  try {
    agent = wait.wrap(await createAgent(config), limits);
    agentRef = agent;
  } catch (error) {
    await environment?.dispose();
    await letGo();
    throw error;
  }
  return {
    agent,
    provider: request.provider,
    model: modelConfig?.model ?? agentClient.model.id,
    contextWindow: modelConfig?.contextWindow ?? agentClient.model.contextWindow,
    thinking,
    permissions: request.permissions,
    redaction: request.redaction,
    browser: browser !== undefined,
    sessionId: request.sessionId,
    close: async () => {
      consolidationAbort.abort();
      try {
        await inFlightConsolidation?.catch(() => undefined);
        await agent.close();
      } finally {
        await letGo(); // a browser that stays open keeps the profile locked for the next session
      }
    },
  };
}

async function browserFor({ settings, env, makeEnvironment, loadBrowser, browserKeeper }: AgentSessionRequest): Promise<Awaited<ReturnType<typeof openBrowser>> | undefined> {
  if (!settings.browser) return undefined;
  // on by default means "when it can be": asked for with a flag or in the file, it is an error that it cannot be
  if (makeEnvironment) {
    if (!settings.browserAsked) return undefined;
    throw new ConfigError("the browser runs on this machine, so it does not go with --ssh or --docker: files it saves would not be where the other tools look");
  }
  // the browser, and the code the agent gives it, run outside the OS sandbox with the person's rights (docs/76)
  if (settings.sandbox) {
    if (!settings.browserAsked) return undefined;
    throw new ConfigError("--sandbox cannot be combined with --browser (the browser runs outside the OS sandbox)");
  }
  if (browserKeeper?.current) return browserKeeper.current;
  try {
    const opened = await openBrowser({ directory: configDirectory(env, homedir()), ...(loadBrowser ? { load: loadBrowser } : {}) });
    if (browserKeeper) browserKeeper.current = opened;
    return opened;
  } catch (error) {
    if (error instanceof BrowserPackageMissing && !settings.browserAsked) return undefined;
    throw error;
  }
}

function modelForSession({ settings, provider, model, sessionId, env, onRetry, keyOptional }: AgentSessionRequest): ModelConfig {
  const config = buildModelConfig({ settings, provider, model, sessionId, env, ...(keyOptional ? { keyOptional } : {}) });
  if (!onRetry) return config;
  return {
    ...config,
    retry: {
      onRetry({ attempt, delayMs, error }) {
        const details = [error.kind, error.transport?.phase, error.transport?.code].filter(Boolean).join(", ");
        onRetry(`The provider failed (${details}): ${error.message.slice(0, 300)}. Trying again in ${(delayMs / 1000).toFixed(1)} s (retry ${attempt}).`);
      },
    },
  };
}

export type AgentSessionFactory = (request: AgentSessionRequest) => Promise<AgentSession>;

/**
 * Memory kept by an older version under the key of the path as given (a linked path) moves, once, to the key of the real path. One
 * rename: it never replaces a memory that is already there, and of two sessions doing it at once one moves it and the other finds it moved.
 */
async function moveLinkedMemory(root: string, cwd: string): Promise<void> {
  const from = join(root, "projects", projectMemoryKey(cwd, { links: "kept" }));
  const to = join(root, "projects", projectMemoryKey(cwd));
  if (from === to) return;
  await mkdir(dirname(to), { recursive: true });
  await rename(from, to).catch(() => undefined); // gone (nothing kept, or moved by another) or a memory already there: both are left as they are
}

/** The memory of the project, and what of its sessions the memory has not read yet. */
interface ProjectMemory {
  plugin: MemoryPlugin;
  unread: UnreadSessions;
}

async function defaultMemoryPlugin(request: AgentSessionRequest, client: LlmClient, getAgent: () => Agent | undefined, signal: AbortSignal): Promise<ProjectMemory | undefined> {
  if (!request.settings.memory) return undefined;
  const root = configDirectory(request.env, homedir());
  const dir = join(root, "projects", projectMemoryKey(request.cwd), "memory");
  await moveLinkedMemory(root, request.cwd);
  const store = createSessionStore(dirname(request.sessionFile));
  const unread = createUnreadSessions({
    dir,
    sessions: async () => {
      const others = (await store.list({ cwd: request.cwd })).filter((meta) => meta.id !== request.sessionId);
      return [...others.map(({ id }) => ({ id, file: store.sessionFile(id) })), { id: request.sessionId, file: request.sessionFile }];
    },
  });
  const plugin = memoryPlugin({
    dir,
    hostFiles: true,
    ...(!request.settings.sandbox ? { globalDir: join(root, "memory") } : {}),
    consolidation: {
      run: createMemoryConsolidator({
        client,
        readSources: unread.read,
        signal,
        onUsage: (usage) =>
          void getAgent()
            ?.log.append({ type: "usage", kind: "memory", usage })
            .catch(() => undefined),
      }),
    },
  });
  return { plugin, unread };
}

function autoConsolidationPlugin(
  { plugin: memory, unread }: ProjectMemory,
  request: AgentSessionRequest,
  signal: AbortSignal,
  track: (promise: Promise<unknown> | undefined) => void,
  getAgent: () => Agent | undefined,
): Plugin {
  const store = createSessionStore(dirname(request.sessionFile));
  let attempted = false;
  let running = false;
  return {
    name: CONSOLIDATION,
    compensates: "background memory consolidation keeps MEMORY.md current without blocking user turns",
    setup(api) {
      api.on("event", (event) => {
        if (event.type !== "run_end" || attempted || running || signal.aborted) return;
        running = true;
        const job = store
          .get(request.sessionId)
          .then(async (owner) => {
            if (owner && owner.cwd !== request.cwd) return;
            // counting reads the sessions, so it waits until the number can matter
            const waiting = (await memory.consolidationStatus()).cooldownRemainingMs > 0;
            const recentSessions = waiting ? 0 : await unread.count();
            if (signal.aborted) return;
            const { ran } = await memory.consolidate({ recentSessions });
            if (ran) attempted = true;
          })
          .catch(async (error: unknown) => {
            if (signal.aborted) return; // the session is closing: a cancelled consolidation is not a failure
            attempted = true; // once per session, not after every run
            const reason = error instanceof Error ? error.message : String(error);
            await getAgent()
              ?.log.append({ type: "custom", customType: "memory_consolidation", data: { ok: false, error: reason } })
              .catch(() => undefined);
            request.onNotice?.(`Memory consolidation failed (${reason.slice(0, 200)}); MEMORY.md was not changed.`);
          })
          .finally(() => {
            running = false;
            track(undefined);
          });
        track(job);
      });
    },
  };
}

// Turning off an index also hides the pinned copy from an earlier session.
function withdrawIndex(customType: string): Plugin {
  return {
    name: `disable-${customType}`,
    setup() {},
    async prepare({ log }) {
      const entries = await log.branch();
      const withdrawn = new Set(entries.flatMap((entry) => (entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [])));
      for (const entry of entries) {
        if (entry.type === "custom_message" && entry.customType === customType && !withdrawn.has(entry.id)) await log.append({ type: "context_edit", targetId: entry.id, replacement: null });
      }
    },
  };
}

function defaultSkillsPlugin(request: AgentSessionRequest): Plugin | undefined {
  if (!request.settings.skills) return undefined;
  const home = request.env.HOME || homedir();
  const dirs = [join(request.cwd, ".agents", "skills"), join(configDirectory(request.env, home), "skills"), join(home, ".agents", "skills")];
  return skillsPlugin({ dirs });
}
