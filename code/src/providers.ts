// Model providers: the built-in ones, the ones from the config file, and turning a choice into the framework's ModelConfig.
import { compatPresets, STANDARD_THINKING_LEVELS } from "./framework.ts";
import type { ModelConfig, ThinkingLevel } from "./framework.ts";
import type { ProviderDefinition, Settings } from "./config.ts";

export class ProviderSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderSetupError";
  }
}

/**
 * Chat Completions providers that are built in. The order is the order tried when the user chose none. Any other endpoint is a model record in the config file.
 *
 * Anthropic is reached through its OpenAI-compatible endpoint, which is meant for trying Claude, not as the full API (platform.claude.com, "OpenAI SDK compatibility"):
 * the thinking level is not sent (`reasoning_effort` is ignored there, and Claude 5 models think by default), the reply carries no thinking, prompt caching is not
 * available, `strict` in tool definitions is ignored, system messages are joined into one, and audio and file inputs are refused. Native Messages API support is a separate piece of work.
 */
export const BUILTIN_PROVIDERS: Record<string, ProviderDefinition> = {
  deepseek: { baseUrl: "https://api.deepseek.com", model: "deepseek-flash", keyEnv: "DEEPSEEK_API_KEY", contextWindow: 1_000_000, compat: "deepseek-flash", images: true },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-5", keyEnv: "OPENAI_API_KEY", contextWindow: 400_000, compat: "openai", images: true },
  anthropic: { baseUrl: "https://api.anthropic.com/v1/", model: "claude-sonnet-5-5", keyEnv: "ANTHROPIC_API_KEY", contextWindow: 200_000, compat: "anthropic", images: true },
};

export interface ProviderListing {
  name: string;
  definition: ProviderDefinition;
  /** Whether the key variable is set. The value is never read into a listing. */
  keyPresent: boolean;
  builtin: boolean;
}

type Environment = Record<string, string | undefined>;

export function allProviders(settings: Pick<Settings, "providers">): Record<string, ProviderDefinition> {
  return { ...BUILTIN_PROVIDERS, ...settings.providers };
}

export function listProviders(settings: Pick<Settings, "providers">, env: Environment): ProviderListing[] {
  return Object.entries(allProviders(settings)).map(([name, definition]) => ({
    name,
    definition,
    keyPresent: Boolean(env[definition.keyEnv]),
    builtin: name in BUILTIN_PROVIDERS && !(name in settings.providers),
  }));
}

/** The provider to use: the one the user chose, else the first one whose key is set; with `withoutKey`, else the first one there is. */
export function chooseProvider(settings: Pick<Settings, "provider" | "providers">, env: Environment, withoutKey = false): string {
  const all = allProviders(settings);
  if (settings.provider !== undefined) {
    if (!(settings.provider in all)) throw new ProviderSetupError(`unknown provider "${settings.provider}" (known: ${Object.keys(all).join(", ")})`);
    return settings.provider;
  }
  const withKey = listProviders(settings, env).find((entry) => entry.keyPresent);
  if (!withKey && withoutKey) return Object.keys(all)[0] as string;
  if (!withKey) {
    const needed = Object.values(all).map((definition) => definition.keyEnv);
    throw new ProviderSetupError(
      `no API key found; set one of: ${needed.join(", ")} ; for any other endpoint set SAKURA_BASE_URL, SAKURA_MODEL and SAKURA_API_KEY, or write ~/.sakura/model.json (\`sakuracode providers\` shows what is set)`,
    );
  }
  return withKey.name;
}

export interface ModelRequest {
  settings: Pick<Settings, "providers">;
  provider: string;
  /** Overrides the provider's default model. */
  model?: string | undefined;
  /** A missing key is not an error here: the first request will fail instead (the screen of a person opens, and the model is changed from inside). */
  keyOptional?: boolean;
  /** Goes into the session header when the provider wants one. */
  sessionId: string;
  env: Environment;
}

function providerCompat(definition: ProviderDefinition): ModelConfig["compat"] {
  return definition.compat === undefined ? undefined : (compatPresets as Record<string, NonNullable<ModelConfig["compat"]>>)[definition.compat];
}

export function providerThinkingLevels(definition: ProviderDefinition | undefined): readonly ThinkingLevel[] {
  if (!definition) return [];
  const compat = providerCompat(definition);
  if (!compat?.thinkingFormat || compat.thinkingFormat === "none") return [];
  return compat.thinkingLevels ?? STANDARD_THINKING_LEVELS;
}

export function buildModelConfig(request: ModelRequest): ModelConfig {
  const definition = allProviders(request.settings)[request.provider];
  if (!definition) throw new ProviderSetupError(`unknown provider "${request.provider}"`);
  const apiKey = request.env[definition.keyEnv] ?? "";
  if (!apiKey && !request.keyOptional) throw new ProviderSetupError(`provider "${request.provider}" needs the environment variable ${definition.keyEnv}`);
  const model = request.model ?? definition.model;
  const compat = providerCompat(definition);
  if (definition.compat !== undefined && !compat)
    throw new ProviderSetupError(`provider "${request.provider}": unknown compat preset "${definition.compat}" (known: ${Object.keys(compatPresets).join(", ")})`);
  const headers = { ...definition.headers, ...(definition.sessionHeader ? { [definition.sessionHeader]: request.sessionId } : {}) };
  const withImages = compat || definition.images !== undefined ? { ...compat, ...(definition.images !== undefined ? { images: definition.images } : {}) } : undefined;
  return {
    baseUrl: definition.baseUrl,
    apiKey,
    model,
    contextWindow: definition.contextWindow,
    ...(withImages ? { compat: withImages } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}
