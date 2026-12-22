// The config file and how settings are resolved: defaults < file < profile < environment < command-line flags.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isThinkingLevel, THINKING_LEVELS } from "./framework.ts";
import type { ThinkingLevel } from "./framework.ts";
import { isPermissionName } from "./permissions.ts";
import type { PermissionName } from "./permissions.ts";
import { parseToml } from "./toml.ts";
import type { TomlTable, TomlValue } from "./toml.ts";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type Thinking = ThinkingLevel;

/** A model provider that speaks chat completions. Built-in ones live in providers.ts; users can add more in the file. */
export interface ProviderDefinition {
  baseUrl: string;
  model: string;
  keyEnv: string;
  contextWindow: number;
  /** Name of a framework compat preset (for example "deepseek"). */
  compat?: string;
  /** The model reads images. */
  images?: boolean;
  /** Header sent with every request. */
  headers?: Record<string, string>;
  /** Header whose value is the session id (OpenCode Go requires one). */
  sessionHeader?: string;
}

export interface McpServerDefinition {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** The values a profile, the file or a flag may set. All optional. */
export interface SettingsLayer {
  provider?: string | undefined;
  model?: string | undefined;
  thinking?: Thinking | undefined;
  permissions?: PermissionName | undefined;
  redaction?: boolean | undefined;
  maxTokens?: number | undefined;
  /** Minutes of idleness after which the provider's prompt cache is gone (compaction then costs the least). */
  cacheTtlMinutes?: number | undefined;
  /** Smallest context (tokens) worth compacting on its own. */
  autoCompactMinTokens?: number | undefined;
  /** Compact by itself when the session has been idle for the cache lifetime. */
  autoCompactIdle?: boolean | undefined;
  /** Seconds one run may take: the agent sees the time left in every request, is asked to finish at 80 percent, and no command outlasts it. */
  timeLimitSeconds?: number | undefined;
  /** The agent has the browser tool (on by default, and only when the package is there). It has a window, opened behind what the person is doing; the agent can close it with the tool\u0027s `window` parameter. */
  browser?: boolean | undefined;
  memory?: boolean | undefined;
  skills?: boolean | undefined;
  /** Confine local tools and spawned commands to cwd using the host OS sandbox (macOS Seatbelt / Linux bwrap). Off by default. */
  sandbox?: boolean | undefined;
  /** Allow outbound network access when `--sandbox` is enabled. On by default. */
  sandboxNetwork?: boolean | undefined;
}

/** Scheduled wake-ups (`[schedule]` in the config file). */
export interface ScheduleSettings {
  enabled: boolean;
  minIntervalMinutes: number;
  maxJobs: number;
  /** Runs of one job; also the number of self wake-ups a session may schedule. */
  maxRuns: number;
  expireDays: number;
  /** The agent has the `schedule_wakeup` tool. */
  wakeupTool: boolean;
  /** A recurring job fires up to this share of its period late (0: exactly on time). */
  jitterPercent: number;
}

export const DEFAULT_SCHEDULE: ScheduleSettings = { enabled: true, minIntervalMinutes: 1, maxJobs: 10, maxRuns: 200, expireDays: 30, wakeupTool: true, jitterPercent: 0 };

export interface FileConfig extends SettingsLayer {
  schedule: Partial<ScheduleSettings>;
  profiles: Record<string, SettingsLayer>;
  providers: Record<string, ProviderDefinition>;
  mcpServers: Record<string, McpServerDefinition>;
}

export interface Settings {
  /** Chosen by the user; undefined means "the first built-in provider whose key is set". */
  provider: string | undefined;
  model: string | undefined;
  thinking: Thinking | undefined;
  permissions: PermissionName;
  redaction: boolean;
  maxTokens: number | undefined;
  cacheTtlMinutes: number;
  autoCompactMinTokens: number;
  autoCompactIdle: boolean;
  timeLimitSeconds: number | undefined;
  /** The browser tool is on unless turned off. Whether it is only the default (`browserAsked` false) decides what a missing package or a remote environment means: no browser, quietly. */
  browser: boolean;
  browserAsked: boolean;
  memory: boolean;
  skills: boolean;
  sandbox: boolean;
  sandboxNetwork: boolean;
  schedule: ScheduleSettings;
  providers: Record<string, ProviderDefinition>;
  mcpServers: Record<string, McpServerDefinition>;
}

export const DEFAULT_SETTINGS: Settings = {
  provider: undefined,
  model: undefined,
  thinking: undefined,
  permissions: "auto",
  redaction: false,
  maxTokens: undefined,
  cacheTtlMinutes: 15,
  autoCompactMinTokens: 20_000,
  autoCompactIdle: false,
  timeLimitSeconds: undefined,
  browser: true,
  browserAsked: false,
  memory: true,
  skills: true,
  sandbox: false,
  sandboxNetwork: true,
  schedule: DEFAULT_SCHEDULE,
  providers: {},
  mcpServers: {},
};

export const emptyFileConfig = (): FileConfig => ({ schedule: {}, profiles: {}, providers: {}, mcpServers: {} });

export function configDirectory(env: Record<string, string | undefined>, home: string): string {
  return env.SAKURA_HOME ?? join(home, ".sakura");
}

export function readConfigFile(path: string): FileConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFileConfig();
    throw new ConfigError(`cannot read ${path}: ${(error as Error).message}`);
  }
  return parseConfig(text, path);
}

/** The provider that `model.json` describes. */
export const MODEL_FILE_PROVIDER = "model.json";

/** `model.json` next to the config file: one endpoint and one model, for whoever wants nothing else. */
export function readModelFile(path: string): ProviderDefinition | undefined {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ConfigError(`cannot read ${path}: ${(error as Error).message}`);
  }
  let value: TomlValue;
  try {
    value = JSON.parse(source) as TomlValue;
  } catch (error) {
    throw new ConfigError(`${path}: ${(error as Error).message}`);
  }
  const table = asTable(value, "the content", path);
  if (table.api_key !== undefined) throw new ConfigError(`${path}: the key is not kept in this file; export it as SAKURA_API_KEY, or name the variable that has it with "key_env"`);
  return readProvider({ key_env: "SAKURA_API_KEY", ...table }, MODEL_FILE_PROVIDER, path);
}

export function parseConfig(text: string, label = "config"): FileConfig {
  let table: TomlTable;
  try {
    table = parseToml(text);
  } catch (error) {
    throw new ConfigError(`${label}: ${(error as Error).message}`);
  }
  const { profiles, providers, mcp, schedule, ...top } = table;
  const config: FileConfig = { ...readLayer(top, label), schedule: readSchedule(asTable(schedule, "schedule", label), label), profiles: {}, providers: {}, mcpServers: {} };
  for (const [name, value] of Object.entries(asTable(profiles, "profiles", label))) config.profiles[name] = readLayer(asTable(value, `profiles.${name}`, label), `${label} profile ${name}`);
  for (const [name, value] of Object.entries(asTable(providers, "providers", label))) config.providers[name] = readProvider(asTable(value, `providers.${name}`, label), name, label);
  const servers = asTable(asTable(mcp, "mcp", label).servers, "mcp.servers", label);
  for (const [name, value] of Object.entries(servers)) config.mcpServers[name] = readMcpServer(asTable(value, `mcp.servers.${name}`, label), name, label);
  return config;
}

function asTable(value: TomlValue | undefined, name: string, label: string): TomlTable {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${label}: ${name} must be a table`);
  return value;
}

const LAYER_KEYS = new Set([
  "provider",
  "model",
  "thinking",
  "permissions",
  "redaction",
  "max_tokens",
  "cache_ttl_minutes",
  "auto_compact_min_tokens",
  "auto_compact_idle",
  "time_limit_seconds",
  "browser",
  "memory",
  "skills",
  "sandbox",
  "sandbox_network",
]);

function readLayer(table: TomlTable, label: string): SettingsLayer {
  for (const key of Object.keys(table)) if (!LAYER_KEYS.has(key)) throw new ConfigError(`${label}: unknown setting "${key}"`);
  const layer: SettingsLayer = {};
  if (table.provider !== undefined) layer.provider = text(table.provider, "provider", label);
  if (table.model !== undefined) layer.model = text(table.model, "model", label);
  if (table.thinking !== undefined) {
    const value = text(table.thinking, "thinking", label);
    if (!isThinkingLevel(value)) throw new ConfigError(`${label}: thinking must be one of ${THINKING_LEVELS.join(", ")}`);
    layer.thinking = value;
  }
  if (table.permissions !== undefined) {
    const value = text(table.permissions, "permissions", label);
    if (!isPermissionName(value)) throw new ConfigError(`${label}: unknown permissions preset "${value}"`);
    layer.permissions = value;
  }
  if (table.redaction !== undefined) {
    if (typeof table.redaction !== "boolean") throw new ConfigError(`${label}: redaction must be true or false`);
    layer.redaction = table.redaction;
  }
  if (table.max_tokens !== undefined) layer.maxTokens = positive(table.max_tokens, "max_tokens", label);
  if (table.cache_ttl_minutes !== undefined) layer.cacheTtlMinutes = positive(table.cache_ttl_minutes, "cache_ttl_minutes", label);
  if (table.auto_compact_min_tokens !== undefined) layer.autoCompactMinTokens = positive(table.auto_compact_min_tokens, "auto_compact_min_tokens", label);
  if (table.auto_compact_idle !== undefined) {
    if (typeof table.auto_compact_idle !== "boolean") throw new ConfigError(`${label}: auto_compact_idle must be true or false`);
    layer.autoCompactIdle = table.auto_compact_idle;
  }
  if (table.time_limit_seconds !== undefined) layer.timeLimitSeconds = positive(table.time_limit_seconds, "time_limit_seconds", label);
  if (table.browser !== undefined) {
    if (typeof table.browser !== "boolean") throw new ConfigError(`${label}: browser must be true or false`);
    layer.browser = table.browser;
  }
  for (const key of ["memory", "skills"] as const) {
    const value = table[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new ConfigError(`${label}: ${key} must be true or false`);
    layer[key] = value;
  }
  if (table.sandbox !== undefined) {
    if (typeof table.sandbox !== "boolean") throw new ConfigError(`${label}: sandbox must be true or false`);
    layer.sandbox = table.sandbox;
  }
  if (table.sandbox_network !== undefined) {
    if (typeof table.sandbox_network !== "boolean") throw new ConfigError(`${label}: sandbox_network must be true or false`);
    layer.sandboxNetwork = table.sandbox_network;
  }
  return layer;
}

function readSchedule(table: TomlTable, label: string): Partial<ScheduleSettings> {
  const known: Record<string, keyof ScheduleSettings> = {
    enabled: "enabled",
    min_interval_minutes: "minIntervalMinutes",
    max_jobs: "maxJobs",
    max_runs: "maxRuns",
    expire_days: "expireDays",
    wakeup_tool: "wakeupTool",
    jitter_percent: "jitterPercent",
  };
  const out: Partial<Record<keyof ScheduleSettings, number | boolean>> = {};
  for (const [key, value] of Object.entries(table)) {
    const field = known[key];
    if (!field) throw new ConfigError(`${label}: unknown setting "schedule.${key}"`);
    if (field === "enabled" || field === "wakeupTool") {
      if (typeof value !== "boolean") throw new ConfigError(`${label}: schedule.${key} must be true or false`);
      out[field] = value;
    } else if (field === "jitterPercent") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100) throw new ConfigError(`${label}: schedule.${key} must be a whole number from 0 to 100`);
      out[field] = value;
    } else out[field] = positive(value, `schedule.${key}`, label);
  }
  return out as Partial<ScheduleSettings>;
}

const text = (value: TomlValue, name: string, label: string): string => {
  if (typeof value !== "string" || value === "") throw new ConfigError(`${label}: ${name} must be a non-empty string`);
  return value;
};

const positive = (value: TomlValue, name: string, label: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${label}: ${name} must be a positive integer`);
  return value;
};

function stringMap(value: TomlValue | undefined, name: string, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  return Object.fromEntries(Object.entries(asTable(value, name, label)).map(([key, inner]) => [key, text(inner, `${name}.${key}`, label)]));
}

function readProvider(table: TomlTable, name: string, label: string): ProviderDefinition {
  const where = `${label}: providers.${name}`;
  for (const required of ["base_url", "model", "key_env"]) if (table[required] === undefined) throw new ConfigError(`${where} needs ${required}`);
  const known = new Set(["base_url", "model", "key_env", "context_window", "compat", "images", "headers", "session_header"]);
  for (const key of Object.keys(table)) if (!known.has(key)) throw new ConfigError(`${where}: unknown setting "${key}"`);
  const headers = stringMap(table.headers, "headers", where);
  if (table.images !== undefined && typeof table.images !== "boolean") throw new ConfigError(`${where}: images must be true or false`);
  return {
    baseUrl: text(table.base_url!, "base_url", where),
    model: text(table.model!, "model", where),
    keyEnv: text(table.key_env!, "key_env", where),
    contextWindow: table.context_window === undefined ? 128_000 : positive(table.context_window, "context_window", where),
    ...(table.compat !== undefined ? { compat: text(table.compat, "compat", where) } : {}),
    ...(table.images !== undefined ? { images: table.images as boolean } : {}),
    ...(headers ? { headers } : {}),
    ...(table.session_header !== undefined ? { sessionHeader: text(table.session_header, "session_header", where) } : {}),
  };
}

function readMcpServer(table: TomlTable, name: string, label: string): McpServerDefinition {
  const where = `${label}: mcp.servers.${name}`;
  if (table.command === undefined) throw new ConfigError(`${where} needs command`);
  const args = table.args;
  if (args !== undefined && (!Array.isArray(args) || args.some((item) => typeof item !== "string"))) throw new ConfigError(`${where}: args must be a list of strings`);
  const env = stringMap(table.env, "env", where);
  return { command: text(table.command, "command", where), ...(args ? { args: args as string[] } : {}), ...(env ? { env } : {}) };
}

export interface ResolveInput {
  file: FileConfig;
  /** What `model.json` says. It is used unless the environment, a flag or a profile names a provider (or the profile a model, which is one of the config file's provider). */
  modelFile?: ProviderDefinition | undefined;
  profile?: string | undefined;
  env: Record<string, string | undefined>;
  /** Values from command-line flags; they win over everything. */
  flags?: SettingsLayer;
}

/** The name of the provider that SAKURA_BASE_URL describes. */
const ENV_PROVIDER = "env";

/** Any Chat Completions endpoint without a config file: SAKURA_BASE_URL, SAKURA_MODEL and SAKURA_API_KEY. */
function environmentProvider(env: Record<string, string | undefined>, model: string | undefined): Record<string, ProviderDefinition> {
  return env.SAKURA_BASE_URL && model ? { [ENV_PROVIDER]: { baseUrl: env.SAKURA_BASE_URL, model, keyEnv: "SAKURA_API_KEY", contextWindow: 128_000 } } : {};
}

/** The environment variables that can set a layer (SAKURA_PROVIDER, SAKURA_MODEL; SAKURA_BASE_URL chooses the endpoint it names). */
export function environmentLayer(env: Record<string, string | undefined>): SettingsLayer {
  const provider = env.SAKURA_PROVIDER || (env.SAKURA_BASE_URL ? ENV_PROVIDER : undefined);
  return { ...(provider ? { provider } : {}), ...(env.SAKURA_MODEL ? { model: env.SAKURA_MODEL } : {}) };
}

export function resolveSettings(input: ResolveInput): Settings {
  const profileName = input.profile ?? undefined;
  const profile = profileName === undefined ? {} : input.file.profiles[profileName];
  if (profile === undefined) throw new ConfigError(`unknown profile "${profileName}" (profiles: ${Object.keys(input.file.profiles).join(", ") || "none"})`);
  const { profiles: _profiles, providers: _providers, mcpServers: _mcp, schedule: _schedule, ...fileLayer } = input.file;
  const useModelFile = input.modelFile !== undefined && profile.provider === undefined && profile.model === undefined;
  const base = useModelFile ? { ...fileLayer, provider: MODEL_FILE_PROVIDER } : fileLayer;
  const layers: SettingsLayer[] = [base, profile, environmentLayer(input.env), input.flags ?? {}];
  const merged: SettingsLayer = Object.assign({}, ...layers.map(definedOnly));
  const endpointModel = input.env.SAKURA_MODEL || input.flags?.model;
  if (input.env.SAKURA_BASE_URL && merged.provider === ENV_PROVIDER && !endpointModel) throw new ConfigError("SAKURA_BASE_URL is set; set SAKURA_MODEL too (the name of the model at that endpoint)");
  // with an endpoint of its own, SAKURA_MODEL names the model there and means nothing to another provider
  if (input.env.SAKURA_BASE_URL && merged.provider !== ENV_PROVIDER) merged.model = input.flags?.model ?? profile.model ?? fileLayer.model;
  // and one named in the config file is not a model of the endpoint in model.json
  if (merged.provider === MODEL_FILE_PROVIDER) merged.model = input.flags?.model ?? (input.env.SAKURA_BASE_URL ? undefined : environmentLayer(input.env).model);
  return {
    ...DEFAULT_SETTINGS,
    provider: merged.provider,
    model: merged.model,
    thinking: merged.thinking,
    permissions: merged.permissions ?? DEFAULT_SETTINGS.permissions,
    redaction: merged.redaction ?? DEFAULT_SETTINGS.redaction,
    maxTokens: merged.maxTokens,
    cacheTtlMinutes: merged.cacheTtlMinutes ?? DEFAULT_SETTINGS.cacheTtlMinutes,
    autoCompactMinTokens: merged.autoCompactMinTokens ?? DEFAULT_SETTINGS.autoCompactMinTokens,
    autoCompactIdle: merged.autoCompactIdle ?? DEFAULT_SETTINGS.autoCompactIdle,
    timeLimitSeconds: merged.timeLimitSeconds,
    browser: merged.browser ?? DEFAULT_SETTINGS.browser,
    browserAsked: merged.browser === true,
    memory: merged.memory ?? DEFAULT_SETTINGS.memory,
    skills: merged.skills ?? DEFAULT_SETTINGS.skills,
    sandbox: merged.sandbox ?? DEFAULT_SETTINGS.sandbox,
    sandboxNetwork: merged.sandboxNetwork ?? DEFAULT_SETTINGS.sandboxNetwork,
    schedule: { ...DEFAULT_SCHEDULE, ...input.file.schedule },
    providers: { ...input.file.providers, ...(input.modelFile ? { [MODEL_FILE_PROVIDER]: input.modelFile } : {}), ...environmentProvider(input.env, endpointModel) },
    mcpServers: input.file.mcpServers,
  };
}

const definedOnly = (layer: SettingsLayer): SettingsLayer => Object.fromEntries(Object.entries(layer).filter(([, value]) => value !== undefined));
