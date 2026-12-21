import assert from "node:assert/strict";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openAgentSession } from "../src/agent-session.ts";
import { BrowserPackageMissing, loadFailure, wantsWindow } from "../src/browser.ts";
import { createBrowserKeeper, openBrowser } from "../src/browser.ts";
import type { BrowserPackage } from "../src/browser.ts";
import { ConfigError, DEFAULT_SETTINGS, parseConfig, resolveSettings } from "../src/config.ts";
import { createLocalEnvironment, isLocalSandboxAvailable } from "../src/framework.ts";
import { createRunDriver } from "../src/run-driver.ts";
import { createTranscript } from "../src/transcript.ts";
import { makeSandbox } from "./support/harness.ts";
import type { Sandbox } from "./support/harness.ts";
import { scriptedClient } from "./support/scripted-client.ts";

describe("the browser", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  function fakePackage() {
    const seen = { made: [] as unknown[], codes: [] as unknown[], closed: 0 };
    const load = async (): Promise<BrowserPackage> => ({
      createBrowserTool(options) {
        seen.made.push(options);
        return {
          name: "browser",
          description: "a browser",
          parameters: { type: "object", properties: { code: { type: "string" } } },
          effect: "network",
          async execute(args) {
            seen.codes.push((args as { code: string }).code);
            return { content: [{ type: "text", text: "the page says hello" }] };
          },
          async close() {
            seen.closed++;
          },
        };
      },
    });
    return { seen, load };
  }
  const open = (client: ReturnType<typeof scriptedClient>, over: Partial<Parameters<typeof openAgentSession>[0]> = {}) =>
    openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: true },
      provider: "scripted",
      sessionId: "s",
      sessionFile: join(sandbox.directory, "s.jsonl"),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction: false,
      env: { SAKURA_HOME: join(sandbox.directory, "home") },
      clients: { agent: client },
      ...over,
    });

  it("the browser is never closed for being idle (idleMinutes 0): it stays until Sakura Code is left", async () => {
    const { seen, load } = fakePackage();
    const opened = await openBrowser({ directory: sandbox.directory, load });
    assert.equal((seen.made[0] as { idleMinutes?: number }).idleMinutes, 0);
    await opened.close();
  });

  it("is on by default, and off by the flag or the file; asked for only when the flag or the file says on", () => {
    const resolved = (file: string, flags: { browser?: boolean } = {}) => {
      const { browser, browserAsked } = resolveSettings({ file: parseConfig(file), env: {}, flags });
      return { browser, browserAsked };
    };
    assert.deepEqual(resolved(""), { browser: true, browserAsked: false });
    assert.deepEqual(resolved("browser = true"), { browser: true, browserAsked: true });
    assert.deepEqual(resolved("browser = false"), { browser: false, browserAsked: false });
    assert.deepEqual(resolved("", { browser: true }), { browser: true, browserAsked: true });
    assert.deepEqual(resolved("browser = true", { browser: false }), { browser: false, browserAsked: false }, "--no-browser wins over the file");
    assert.throws(() => parseConfig('browser = "yes"'), ConfigError);
  });

  it("gives the model the tool, with one profile for all projects and the pictures next to the session, and closes it with the session", async () => {
    const { seen, load } = fakePackage();
    const client = scriptedClient([{ toolCalls: [{ name: "browser", args: { code: "return 1" } }] }, { text: "done" }]);
    const session = await open(client, { loadBrowser: load });
    await createRunDriver(createTranscript()).run(session.agent, "look");
    assert.deepEqual(seen.codes, ["return 1"]);
    assert.match(JSON.stringify(client.requests[1]!.messages), /the page says hello/);
    assert.deepEqual(seen.made, [
      {
        shots: join(sandbox.directory, "home", "browser", "shots"),
        idleMinutes: 0,
        chrome: {
          profile: join(sandbox.directory, "home", "browser"),
          ...(wantsWindow(process.platform, process.env, {}) ? { headless: false } : {}),
        },
      },
    ]);
    assert.equal(session.browser, true);
    assert.equal(seen.closed, 0);
    await session.close();
    assert.equal(seen.closed, 1);
  });

  it("stays open when the session is reopened with another model or permissions: the keeper closes it, once", async () => {
    const { seen, load } = fakePackage();
    const keeper = createBrowserKeeper();
    const first = await open(scriptedClient([{ text: "a" }]), { loadBrowser: load, browserKeeper: keeper });
    await first.close();
    assert.equal(seen.closed, 0, "closing a session does not close the browser it shares with the next one");
    const second = await open(scriptedClient([{ text: "b" }]), { loadBrowser: load, browserKeeper: keeper, permissions: "auto" });
    assert.equal(seen.made.length, 1, "the same browser, not a new one");
    assert.equal(second.browser, true);
    await second.close();
    await keeper.close();
    await keeper.close();
    assert.equal(seen.closed, 1);
  });

  it("never deletes pictures: opening the browser leaves old ones where they are", async () => {
    const old = join(sandbox.directory, "home", "browser", "shots"); // (an older version kept the pictures of all conversations directly here)
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "old.png"), "x");
    await utimes(join(old, "old.png"), new Date(Date.now() - 400 * 86_400_000), new Date(Date.now() - 400 * 86_400_000));
    const { seen, load } = fakePackage();
    const session = await open(scriptedClient([{ text: "ok" }]), { loadBrowser: load });
    assert.deepEqual(await readdir(old), ["old.png"]);
    assert.equal(seen.made.length, 1);
    await session.close();
  });

  it("lets go of the browser when the agent cannot be built", async () => {
    const failures: Array<Partial<Parameters<typeof openAgentSession>[0]>> = [
      {
        extraPlugins: [
          {
            name: "broken",
            setup() {
              throw new Error("broken plugin");
            },
          },
        ],
      },
    ];
    for (const over of failures) {
      const { seen, load } = fakePackage();
      await assert.rejects(open(scriptedClient([{ text: "x" }]), { loadBrowser: load, ...over }));
      assert.equal(seen.closed, 1, JSON.stringify(Object.keys(over)));
    }
  });

  it("is not there when it is off or the preset only reads", async () => {
    for (const over of [{ settings: { ...DEFAULT_SETTINGS, browser: false } }, { permissions: "read-only" as const }]) {
      const client = scriptedClient([{ text: "ok" }]);
      const session = await open(client, {
        ...over,
        loadBrowser: () => {
          throw new Error("must not be loaded");
        },
      });
      await createRunDriver(createTranscript()).run(session.agent, "hi");
      assert.equal(
        client.requests[0]!.tools.some((tool) => tool.name === "browser"),
        false,
      );
      assert.equal(session.browser, false);
      await session.close();
    }
  });

  it("is refused when the other tools run on another machine: files would not be where the agent looks", async () => {
    await assert.rejects(
      open(scriptedClient([]), { settings: { ...DEFAULT_SETTINGS, browser: true, browserAsked: true }, makeEnvironment: async () => assert.fail("must not be made") }),
      /--ssh or --docker/,
    );
  });

  it("goes without, quietly, when it was only the default: another machine (--ssh, --docker) or no package", async () => {
    const notLoaded = () => {
      throw new Error("must not be loaded");
    };
    // the environment of --ssh and --docker comes from the same hook; here a local one stands in for it
    const remote = await open(scriptedClient([{ text: "ok" }]), {
      settings: { ...DEFAULT_SETTINGS, browser: true, browserAsked: false },
      makeEnvironment: async () => createLocalEnvironment(sandbox.directory),
      loadBrowser: notLoaded,
    });
    assert.equal(remote.browser, false);
    await remote.close();
    const missing = () => Promise.reject(new BrowserPackageMissing("not installed"));
    const without = await open(scriptedClient([{ text: "ok" }]), { settings: { ...DEFAULT_SETTINGS, browser: true, browserAsked: false }, loadBrowser: missing });
    assert.equal(without.browser, false);
    await without.close();
    await assert.rejects(open(scriptedClient([]), { settings: { ...DEFAULT_SETTINGS, browser: true, browserAsked: true }, loadBrowser: missing }), BrowserPackageMissing);
    // a real fault in the package is never hidden
    await assert.rejects(open(scriptedClient([]), { loadBrowser: () => Promise.reject(new Error("broken package")) }), /broken package/);
  });

  // the browser and the code given to it run outside the OS sandbox with the person's rights (docs/76 F1), so a sandboxed session has none
  it("is refused with --sandbox when asked for, and quietly left out (a kept one too) when it was only the default", { skip: !isLocalSandboxAvailable() }, async () => {
    const notLoaded = () => {
      throw new Error("must not be loaded");
    };
    await assert.rejects(open(scriptedClient([]), { settings: { ...DEFAULT_SETTINGS, browser: true, browserAsked: true, sandbox: true }, loadBrowser: notLoaded }), /--sandbox/);
    const keeper = createBrowserKeeper();
    const kept = { plugin: { name: "browser", setup: () => assert.fail("a kept browser must not join a sandboxed session") }, close: async () => {} };
    keeper.current = kept;
    const client = scriptedClient([{ text: "ok" }]);
    const session = await open(client, { settings: { ...DEFAULT_SETTINGS, browser: true, browserAsked: false, sandbox: true }, loadBrowser: notLoaded, browserKeeper: keeper });
    await createRunDriver(createTranscript()).run(session.agent, "hi");
    assert.equal(session.browser, false);
    assert.equal(
      client.requests[0]!.tools.some((tool) => tool.name === "browser"),
      false,
    );
    await session.close();
    assert.equal(keeper.current, kept, "the kept browser belongs to the run, not to this session");
  });

  it("tells a missing package from a missing dependency and from an old package", () => {
    const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
    assert.ok(loadFailure(failure("ERR_MODULE_NOT_FOUND", "Cannot find package 'sakura-agent-tools' imported from /x")) instanceof BrowserPackageMissing);
    const dependency = failure("ERR_MODULE_NOT_FOUND", "Cannot find package 'playwright-core' imported from /x/sakura-agent-tools/browser/runner.ts");
    assert.equal(loadFailure(dependency), dependency);
    const old = loadFailure(failure("ERR_PACKAGE_PATH_NOT_EXPORTED", 'Package subpath "./browser" is not defined'));
    assert.ok(old instanceof ConfigError && !(old instanceof BrowserPackageMissing));
    assert.match((old as Error).message, /too old/);
  });

  it("opens a window where there is a screen and never with BROWSER_USE_HEADLESS=1", () => {
    const none = {};
    assert.equal(wantsWindow("darwin", {}, none), true);
    assert.equal(wantsWindow("win32", {}, none), true);
    assert.equal(wantsWindow("linux", {}, none), false);
    assert.equal(wantsWindow("linux", { DISPLAY: ":0" }, none), true);
    assert.equal(wantsWindow("linux", { WAYLAND_DISPLAY: "wayland-0" }, none), true);
    assert.equal(wantsWindow("linux", {}, { findScreen: () => "/usr/bin/Xvfb" }), true);
    assert.equal(wantsWindow("darwin", { BROWSER_USE_HEADLESS: "1" }, none), false);
  });

  it("refuses an explicit --browser with a preset that names its own tools", async () => {
    await assert.rejects(open(scriptedClient([]), { permissions: "read-only", settings: { ...DEFAULT_SETTINGS, browser: true, browserAsked: true }, loadBrowser: fakePackage().load }), ConfigError);
  });
});

describe("the browser package comes with the install", () => {
  it("is a dependency of sakuracode, so that `npm install -g sakuracode` always brings the browser the program says it has by default", async () => {
    const manifest = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../package.json", import.meta.url), "utf8")) as {
      optionalDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    assert.match(
      manifest.dependencies?.["sakura-agent-tools"] ?? "",
      /^\d+\.\d+\.\d+$/,
      "one fixed version (as the other dependencies), so that every install brings the browser package this release was tested with",
    );
    assert.equal(manifest.optionalDependencies?.["sakura-agent-tools"], undefined, "not optional: an install without it would have no browser and say nothing");
  });
});
