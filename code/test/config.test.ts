import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, parseConfig, resolveSettings, emptyFileConfig, configDirectory, readModelFile } from "../src/config.ts";
import { buildModelConfig, chooseProvider } from "../src/providers.ts";

const sample = `
provider = "opencode"
permissions = "strict"
max_tokens = 4000

[profiles.fast]
provider = "deepseek"
thinking = "low"
redaction = true

[providers.lab]
base_url = "https://example.test/v1"
model = "m1"
key_env = "LAB_KEY"
headers = { "x-a" = "b" }
session_header = "x-session"

[mcp.servers.files]
command = "npx"
args = ["-y", "srv"]
`;

describe("config", () => {
  it("reads the file, profiles, providers and mcp servers", () => {
    const file = parseConfig(sample);
    assert.equal(file.provider, "opencode");
    assert.equal(file.maxTokens, 4000);
    assert.deepEqual(file.profiles.fast, { provider: "deepseek", thinking: "low", redaction: true });
    assert.deepEqual(file.providers.lab, { baseUrl: "https://example.test/v1", model: "m1", keyEnv: "LAB_KEY", contextWindow: 128000, headers: { "x-a": "b" }, sessionHeader: "x-session" });
    assert.deepEqual(file.mcpServers.files, { command: "npx", args: ["-y", "srv"] });
  });

  it("a time limit comes from the file or a profile, and a flag wins", () => {
    const file = parseConfig("time_limit_seconds = 900\n[profiles.bench]\ntime_limit_seconds = 1800\n");
    assert.equal(resolveSettings({ file, env: {} }).timeLimitSeconds, 900);
    assert.equal(resolveSettings({ file, profile: "bench", env: {} }).timeLimitSeconds, 1800);
    assert.equal(resolveSettings({ file, profile: "bench", env: {}, flags: { timeLimitSeconds: 60 } }).timeLimitSeconds, 60);
    assert.equal(resolveSettings({ file: emptyFileConfig(), env: {} }).timeLimitSeconds, undefined);
    assert.throws(() => parseConfig("time_limit_seconds = -1\n"), ConfigError);
  });

  it("defaults: review preset auto, redaction off, no provider chosen", () => {
    const settings = resolveSettings({ file: emptyFileConfig(), env: {} });
    assert.equal(settings.permissions, "auto");
    assert.equal(settings.redaction, false);
    assert.equal(settings.provider, undefined);
  });

  it("applies file < profile < environment < flags", () => {
    const file = parseConfig(sample);
    assert.equal(resolveSettings({ file, env: {} }).provider, "opencode");
    assert.equal(resolveSettings({ file, profile: "fast", env: {} }).provider, "deepseek");
    assert.equal(resolveSettings({ file, profile: "fast", env: { SAKURA_PROVIDER: "lab" } }).provider, "lab");
    assert.equal(resolveSettings({ file, profile: "fast", env: { SAKURA_PROVIDER: "lab" }, flags: { provider: "opencode" } }).provider, "opencode");
    const fast = resolveSettings({ file, profile: "fast", env: {} });
    assert.equal(fast.redaction, true);
    assert.equal(fast.permissions, "strict");
    assert.equal(fast.thinking, "low");
  });

  it("any endpoint works from the environment alone, and wins over the file", () => {
    const env = { SAKURA_BASE_URL: "http://127.0.0.1:8000/v1", SAKURA_MODEL: "m", SAKURA_API_KEY: "k", DEEPSEEK_API_KEY: "other" };
    for (const file of [emptyFileConfig(), parseConfig(sample)]) {
      const settings = resolveSettings({ file, env });
      const provider = chooseProvider(settings, env);
      const model = buildModelConfig({ settings, provider, model: settings.model, sessionId: "s", env });
      assert.deepEqual([model.baseUrl, model.model, model.apiKey], ["http://127.0.0.1:8000/v1", "m", "k"]);
    }
    assert.equal(resolveSettings({ file: emptyFileConfig(), env: { ...env, SAKURA_PROVIDER: "deepseek" } }).provider, "deepseek");
    assert.throws(() => resolveSettings({ file: emptyFileConfig(), env: { SAKURA_BASE_URL: "http://x" } }), /set SAKURA_MODEL too/);
  });

  it("the model named for the endpoint in the environment is not sent to another provider", () => {
    const here = { SAKURA_BASE_URL: "http://x", SAKURA_API_KEY: "k", DEEPSEEK_API_KEY: "other" };
    const resolved = (env: Record<string, string>, flags = {}) => resolveSettings({ file: emptyFileConfig(), env, flags });
    assert.equal(resolved({ ...here, SAKURA_MODEL: "mine" }, { provider: "deepseek" }).model, undefined);
    assert.equal(resolved({ ...here, SAKURA_MODEL: "mine" }, { provider: "deepseek", model: "chosen" }).model, "chosen");
    assert.equal(resolved(here, { provider: "deepseek" }).provider, "deepseek"); // nothing of the endpoint is needed
    assert.equal(resolved(here, { model: "chosen" }).model, "chosen");
    assert.equal(resolved({ SAKURA_MODEL: "m", DEEPSEEK_API_KEY: "k" }, { provider: "deepseek" }).model, "m"); // with no endpoint it is the model of any provider
  });

  it("idle compaction: off by default, file values and a profile override", () => {
    assert.deepEqual(
      (({ cacheTtlMinutes, autoCompactMinTokens, autoCompactIdle }) => ({ cacheTtlMinutes, autoCompactMinTokens, autoCompactIdle }))(resolveSettings({ file: emptyFileConfig(), env: {} })),
      { cacheTtlMinutes: 15, autoCompactMinTokens: 20_000, autoCompactIdle: false },
    );
    const file = parseConfig("cache_ttl_minutes = 10\nauto_compact_min_tokens = 30000\nauto_compact_idle = true\n[profiles.quiet]\nauto_compact_idle = false\n");
    const base = resolveSettings({ file, env: {} });
    assert.deepEqual([base.cacheTtlMinutes, base.autoCompactMinTokens, base.autoCompactIdle], [10, 30_000, true]);
    assert.equal(resolveSettings({ file, profile: "quiet", env: {} }).autoCompactIdle, false);
    assert.throws(() => parseConfig("auto_compact_idle = 1"), /auto_compact_idle must be true or false/);
    assert.throws(() => parseConfig("cache_ttl_minutes = 0"), /positive integer/);
  });

  it("a flag that is not set does not hide the file value", () => {
    const file = parseConfig(sample);
    assert.equal(resolveSettings({ file, env: {}, flags: { provider: undefined } }).provider, "opencode");
  });

  it("rejects unknown profiles, keys and bad values with a clear message", () => {
    assert.throws(() => resolveSettings({ file: parseConfig(sample), profile: "nope", env: {} }), /unknown profile "nope"/);
    assert.throws(() => parseConfig('colour = "red"'), /unknown setting "colour"/);
    assert.throws(() => parseConfig('permissions = "root"'), /unknown permissions preset/);
    assert.throws(() => parseConfig('thinking = "ultra"'), /thinking must be/);
    assert.throws(() => parseConfig("redaction = 1"), /redaction must be/);
    assert.throws(() => parseConfig('[providers.x]\nmodel = "m"'), /needs base_url/);
    assert.throws(() => parseConfig("a = "), ConfigError);
  });

  it("config directory comes from SAKURA_HOME or the home directory", () => {
    assert.equal(configDirectory({ SAKURA_HOME: "/x" }, "/home/u"), "/x");
    assert.equal(configDirectory({}, "/home/u"), "/home/u/.sakura");
  });
});

// The evaluation material is kept out of the public repository; where it is absent this test is skipped.
const benchProfile = new URL("../../packages/evals/tbench/config.toml", import.meta.url);

describe("the bench profile (packages/evals/tbench/config.toml)", () => {
  it("is a valid config whose tbench profile has no review and no redaction, uses DeepSeek, and leaves the time to the bridge", { skip: !existsSync(benchProfile) }, () => {
    const text = readFileSync(benchProfile, "utf8");
    const settings = resolveSettings({ file: parseConfig(text, "tbench"), profile: "tbench", env: {} });
    assert.equal(settings.provider, "deepseek");
    assert.equal(settings.permissions, "full-access");
    assert.equal(settings.redaction, false);
    assert.equal(settings.thinking, "medium");
    assert.equal(settings.timeLimitSeconds, undefined);
  });
});

describe("model.json", () => {
  const load = (content: string | undefined) => {
    const dir = mkdtempSync(join(tmpdir(), "model-json-"));
    try {
      if (content !== undefined) writeFileSync(join(dir, "model.json"), content);
      return readModelFile(join(dir, "model.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const file = parseConfig('provider = "deepseek"\nmodel = "deepseek-other"\nmemory = false\n[profiles.fast]\nmodel = "deepseek-fast"\n[profiles.quiet]\nmemory = true\n');
  const modelFile = load('{ "base_url": "http://x/v1", "model": "m" }');
  const chosen = (input: Partial<Parameters<typeof resolveSettings>[0]>) => {
    const { provider, model } = resolveSettings({ file, modelFile, env: {}, ...input });
    return [provider, model];
  };

  it("needs an address and a model, and is then what is used; the other settings of the config file stay", () => {
    const settings = resolveSettings({ file, modelFile, env: {} });
    assert.equal(settings.provider, "model.json");
    assert.equal(settings.model, undefined, "the model named for another provider is not sent to this one");
    assert.equal(settings.memory, false);
    assert.deepEqual(settings.providers["model.json"], { baseUrl: "http://x/v1", model: "m", keyEnv: "SAKURA_API_KEY", contextWindow: 128_000 });
  });

  it("each model goes to the provider it was named for", () => {
    assert.deepEqual(chosen({ profile: "quiet" }), ["model.json", undefined]);
    assert.deepEqual(chosen({ profile: "fast" }), ["deepseek", "deepseek-fast"]);
    assert.deepEqual(chosen({ flags: { provider: "deepseek" } }), ["deepseek", "deepseek-other"]);
    assert.deepEqual(chosen({ flags: { model: "other" } }), ["model.json", "other"]);
    assert.deepEqual(chosen({ env: { SAKURA_BASE_URL: "http://y", SAKURA_MODEL: "n" } }), ["env", "n"]);
    assert.deepEqual(chosen({ env: { SAKURA_BASE_URL: "http://y", SAKURA_MODEL: "n" }, flags: { provider: "model.json" } }), ["model.json", undefined]);
    assert.deepEqual(chosen({ env: { SAKURA_MODEL: "n" } }), ["model.json", "n"]);
  });

  it("can name a variable that already has the key; without the file nothing changes, and a wrong one says what is wrong", () => {
    assert.equal(load('{ "base_url": "http://x/v1", "model": "m", "key_env": "MINE" }')!.keyEnv, "MINE");
    assert.equal(load(undefined), undefined);
    for (const [content, message] of [
      ["{", /model\.json/],
      ["null", /must be a table/],
      ["[]", /must be a table/],
      ['{ "model": "m" }', /needs base_url/],
      ['{ "base_url": "x", "model": "m", "headers": null }', /must be a table/],
      ['{ "base_url": "x", "model": "m", "api_key": "k" }', /SAKURA_API_KEY/],
    ] as const)
      assert.throws(
        () => load(content),
        (error: unknown) => error instanceof ConfigError && message.test(error.message),
        content,
      );
  });
});
