// Exact details of reading the settings: the defaults, what a bad value in the file says, the edges of the numbers.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ConfigError, DEFAULT_SCHEDULE, DEFAULT_SETTINGS, parseConfig, readConfigFile, resolveSettings } from "../src/config.ts";

const refuses = (text: string, said: RegExp) =>
  assert.throws(
    () => parseConfig(text),
    (error) => error instanceof ConfigError && said.test(error.message),
    text,
  );

describe("the defaults", () => {
  it("of the schedule: on, a minute apart at least, 10 jobs, 200 runs, 30 days, the wake-up tool, no jitter", () => {
    assert.deepEqual(DEFAULT_SCHEDULE, { enabled: true, minIntervalMinutes: 1, maxJobs: 10, maxRuns: 200, expireDays: 30, wakeupTool: true, jitterPercent: 0 });
    assert.deepEqual(resolveSettings({ file: parseConfig(""), env: {}, flags: {} }).schedule, DEFAULT_SCHEDULE);
  });
  it("the browser is on by default and asked for only when the file or the flag says so", () => {
    assert.equal(DEFAULT_SETTINGS.browser, true);
    assert.equal(DEFAULT_SETTINGS.browserAsked, false);
    assert.equal(resolveSettings({ file: parseConfig(""), env: {}, flags: {} }).browserAsked, false);
    assert.equal(resolveSettings({ file: parseConfig("browser = true"), env: {}, flags: {} }).browserAsked, true);
    assert.equal(resolveSettings({ file: parseConfig("browser = false"), env: {}, flags: {} }).browserAsked, false);
  });
});

describe("the settings of the schedule in the file", () => {
  it("are read by their names, and a name that is not one is refused", () => {
    const file = parseConfig("[schedule]\nenabled = false\nmin_interval_minutes = 5\nmax_jobs = 3\nmax_runs = 7\nexpire_days = 2\nwakeup_tool = false\njitter_percent = 10");
    assert.deepEqual(file.schedule, { enabled: false, minIntervalMinutes: 5, maxJobs: 3, maxRuns: 7, expireDays: 2, wakeupTool: false, jitterPercent: 10 });
    refuses("[schedule]\nspeed = 3", /unknown setting "schedule.speed"/);
  });
  it("a switch has to be true or false", () => {
    refuses("[schedule]\nenabled = 1", /schedule.enabled must be true or false/);
    refuses('[schedule]\nwakeup_tool = "yes"', /schedule.wakeup_tool must be true or false/);
  });
  it("the jitter is a whole number from 0 to 100, both ends allowed", () => {
    assert.equal(parseConfig("[schedule]\njitter_percent = 0").schedule.jitterPercent, 0);
    assert.equal(parseConfig("[schedule]\njitter_percent = 100").schedule.jitterPercent, 100);
    for (const bad of ["-1", "101", "1.5", '"10"', "true"]) refuses(`[schedule]\njitter_percent = ${bad}`, /jitter_percent must be a whole number from 0 to 100/);
  });
  it("the other numbers are positive whole numbers", () => {
    for (const name of ["min_interval_minutes", "max_jobs", "max_runs", "expire_days"]) {
      assert.equal((parseConfig(`[schedule]\n${name} = 1`).schedule as Record<string, number>)[name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())], 1);
      for (const bad of ["0", "-3", "2.5", '"4"']) refuses(`[schedule]\n${name} = ${bad}`, /must be a positive integer/);
    }
  });
});

describe("the other settings of the file", () => {
  it("the browser has to be true or false", () => {
    refuses('browser = "yes"', /browser must be true or false/);
    refuses("browser = 1", /browser must be true or false/);
  });
  it("a section has to be a table, and a text has to be a text that is not empty", () => {
    refuses("providers = 3", /providers must be a table/);
    refuses('providers = ["x"]', /providers must be a table/);
    refuses('model = ""', /model must be a non-empty string/);
    refuses("model = 3", /model must be a non-empty string/);
  });
  it("whether a provider reads images has to be true or false", () => {
    const provider = (images: string) => `[providers.p]\nbase_url = "https://x.test/v1"\nmodel = "m"\nkey_env = "K"\nimages = ${images}`;
    assert.equal(parseConfig(provider("true")).providers.p?.images, true);
    assert.equal(parseConfig(provider("false")).providers.p?.images, false);
    refuses(provider('"yes"'), /images must be true or false/);
  });
  it("the arguments of an MCP server are a list of texts", () => {
    refuses('[mcp.servers.x]\ncommand = "node"\nargs = "a b"', /args/);
    refuses('[mcp.servers.x]\ncommand = "node"\nargs = [1, 2]', /args/);
    assert.deepEqual(parseConfig('[mcp.servers.x]\ncommand = "node"\nargs = ["a", "b"]').mcpServers.x?.args, ["a", "b"]);
  });
  it("a file that is not there is an empty configuration; a file that cannot be read is an error", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-exact-"));
    try {
      assert.deepEqual(readConfigFile(join(dir, "missing.toml")), parseConfig(""));
      assert.throws(
        () => readConfigFile(dir),
        (error) => error instanceof ConfigError && /cannot read/.test(error.message),
      ); // a directory is not a file
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
