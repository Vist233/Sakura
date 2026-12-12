// Creating and closing a framework agent for one choice of provider, model, permissions and session file.
// Switching the provider or the permissions means closing this and opening another on the same session file.
import { homedir } from "node:os";
import { join } from "node:path";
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
import { resolveThinkingLevel } from "./thinking.ts";
import { createToolOutputObserver } from "./tool-output.ts";
import { corePlugins, createAgent, createChatClient, createLocalEnvironment, limitsPlugin, memoryPlugin, projectMemoryKey, skillsPlugin } from "./framework.ts";
import type { Agent, AgentConfig, Environment, LlmClient, ModelConfig, Plugin, ThinkingLevel } from "./framework.ts";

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

const MARKDOWN_RULE = "Write your replies in Markdown: short paragraphs, lists where they help, and fenced code blocks with a language tag for code and commands.";

export async function openAgentSession(request: AgentSessionRequest): Promise<AgentSession> {
  const modelConfig: ModelConfig | undefined = request.clients ? undefined : modelForSession(request);
  // a level this model does not offer (from the config, or saved with a session on another model) becomes the nearest one it has
  const levels = providerThinkingLevels(allProviders(request.settings)[request.provider]);
  const thinking = modelConfig ? resolveThinkingLevel(levels, request.thinking) : request.thinking;
  const agentClient = request.clients?.agent ?? createChatClient(modelConfig!);
  const reviewClient = request.clients?.reviewer ?? agentClient;
  const guards = buildGuards({ permissions: request.permissions, redaction: request.redaction, reviewLlm: reviewClient, requestApproval: request.requestApproval });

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
    environment = request.makeEnvironment ? await request.makeEnvironment() : createLocalEnvironment(request.cwd, { jobsDir: tasksDirectory(request.sessionId) });
  } catch (error) {
    await letGo();
    throw error;
  }
  const output = createToolOutputObserver();
  let memory: Plugin | undefined;
  let skills: Plugin | undefined;
  try {
    memory = defaultMemoryPlugin(request);
    skills = defaultSkillsPlugin(request);
  } catch (error) {
    await environment?.dispose();
    await letGo();
    throw error;
  }
  const config: AgentConfig = {
    model: modelConfig ?? agentClient,
    ...(environment ? { environment } : {}),
    cwd: request.cwd,
    sessionFile: request.sessionFile,
    plugins: [
      ...withTimeLimit(corePlugins(), request.timeLimitSeconds),
      ...(memory ? [memory] : []),
      ...(skills ? [skills] : []),
      ...(browser ? [browser.plugin] : []),
      ...guards.plugins,
      output.plugin,
      ...(request.extraPlugins ?? []),
    ],
    onToolOutput: output.observe,
    bashSoftTimeoutMs: BASH_FOREGROUND_LIMIT_MS,
    rules: [MARKDOWN_RULE],
    ...(guards.tools ? { tools: guards.tools } : {}),
    ...(thinking ? { thinking } : {}),
    ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
    ...(Object.keys(request.settings.mcpServers).length > 0 ? { mcp: { servers: request.settings.mcpServers } } : {}),
  };
  let agent: Agent;
  try {
    agent = await createAgent(config);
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
      try {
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

/** The built-in plugins with the limits plugin given the time limit, when there is one (it stays in its place in the list). */
function withTimeLimit(plugins: Plugin[], seconds: number | undefined): Plugin[] {
  return seconds === undefined ? plugins : plugins.map((plugin) => (plugin.name === "limits" ? limitsPlugin({ maxRunSeconds: seconds }) : plugin));
}

function defaultMemoryPlugin(request: AgentSessionRequest): Plugin | undefined {
  if (request.env.SAKURA_DISABLE_MEMORY === "1") return undefined;
  const dir = join(configDirectory(request.env, homedir()), "projects", projectMemoryKey(request.cwd), "memory");
  return memoryPlugin({ dir });
}

function defaultSkillsPlugin(request: AgentSessionRequest): Plugin | undefined {
  if (request.env.SAKURA_DISABLE_SKILLS === "1") return undefined;
  const home = request.env.HOME || homedir();
  const dirs = [join(request.cwd, ".agents", "skills"), join(configDirectory(request.env, home), "skills"), join(home, ".agents", "skills")];
  return skillsPlugin({ dirs });
}
