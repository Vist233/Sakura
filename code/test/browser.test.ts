import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openAgentSession } from "../src/agent-session.ts";
import type { BrowserPackage } from "../src/browser.ts";
import { ConfigError, DEFAULT_SETTINGS, parseConfig, resolveSettings } from "../src/config.ts";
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

  it("is off unless asked for, from the file or a flag", () => {
    assert.equal(DEFAULT_SETTINGS.browser, false);
    assert.equal(resolveSettings({ file: parseConfig("browser = true"), env: {} }).browser, true);
    assert.equal(resolveSettings({ file: parseConfig("browser = false"), env: {}, flags: { browser: true } }).browser, true);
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
    for (const over of [{ settings: DEFAULT_SETTINGS }, { permissions: "read-only" as const }]) {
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
    await assert.rejects(open(scriptedClient([]), { makeEnvironment: async () => assert.fail("must not be made") }), /--ssh or --docker/);
  });
});
