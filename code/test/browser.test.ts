import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openAgentSession } from "../src/agent-session.ts";
import { BrowserPackageMissing } from "../src/browser.ts";
import type { BrowserPackage } from "../src/browser.ts";
import { ConfigError, DEFAULT_SETTINGS, parseConfig, resolveSettings } from "../src/config.ts";
import { createLocalEnvironment } from "../src/framework.ts";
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
        shots: join(sandbox.directory, "s", "shots"),
        chrome: {
          profile: join(sandbox.directory, "home", "browser"),
          ...(process.env.BROWSER_USE_HEADLESS === "1" || (process.platform === "linux" && !process.env.DISPLAY) ? {} : { headless: false }),
        },
      },
    ]);
    assert.equal(session.browser, true);
    assert.equal(seen.closed, 0);
    await session.close();
    assert.equal(seen.closed, 1);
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
});
