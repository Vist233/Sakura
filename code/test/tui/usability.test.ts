// Can a person use it? Every command is reached the way a person does: open the list with "/", go to the row with the arrows, press Enter; then what the
// screen shows must be that command's own answer. A new command without a line here fails the first test.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runTui } from "../../src/tui/app.ts";
import { DEFAULT_SETTINGS } from "../../src/config.ts";
import { createSessionStore } from "../../src/session-store.ts";
import { COMMANDS } from "../../src/slash-commands.ts";
import { makeSandbox } from "../support/harness.ts";
import type { Sandbox } from "../support/harness.ts";
import { scriptedClient } from "../support/scripted-client.ts";
import { VirtualTerminal } from "../support/vt.ts";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ESC = "\u001b";
const LIST = /↑\/↓ choose · Enter select · Esc cancel/;

/** What the screen shows when the command ran, and nothing else shows. `list`: it opens a list, which Esc must close with nothing changed. */
const EXPECTED: Record<string, { shows: RegExp; list?: boolean }> = {
  help: { shows: /What it does/ },
  status: { shows: /Permissions/ },
  model: { shows: /^Model {2}/m, list: true },
  thinking: { shows: /^Thinking {2}/m, list: true },
  permissions: { shows: /^Permissions {2}/m, list: true },
  redaction: { shows: /^Redaction {2}/m, list: true },
  compact: { shows: /Nothing worth summarising yet/ },
  new: { shows: /New session/ },
  clear: { shows: /New session/ },
  resume: { shows: /There are no earlier sessions to resume/ },
  fork: { shows: /There is nothing to fork yet/ },
  undo: { shows: /There is no message to undo/ },
  rename: { shows: /^› \/rename$/m },
  init: { shows: /MODEL_ANSWERED/ },
  review: { shows: /MODEL_ANSWERED/ },
  diff: { shows: /No uncommitted changes/ },
  goal: { shows: /No goal is set/ },
  loop: { shows: /There are no scheduled jobs|No scheduled/ },
  in: { shows: /^› \/in$/m },
  mcp: { shows: /^MCP servers {2}/m, list: true },
  tasks: { shows: /No background tasks are running/ },
  exit: { shows: /./ }, // it ends the program: checked by its exit
};

describe("usability of the commands", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  function launch(columns = 100) {
    const terminal = new VirtualTerminal(columns);
    const stdin = new PassThrough();
    const running = runTui({
      controller: {
        settings: {
          ...DEFAULT_SETTINGS,
          permissions: "full-access",
          thinking: "medium",
          providers: { scripted: { baseUrl: "https://example.test", model: "faux", keyEnv: "TEST_KEY", contextWindow: 100_000, compat: "commandcode-deepseek" } },
          mcpServers: { stub: { command: process.execPath, args: [new URL("../acp/support/mcp-stub.mjs", import.meta.url).pathname] } },
        },
        cwd: sandbox.directory,
        home: undefined,
        env: {},
        store: createSessionStore(join(sandbox.directory, "sessions")),
        clients: { agent: scriptedClient(() => ({ text: "MODEL_ANSWERED" })) },
        runShell: async () => ({ output: "", exitCode: 0, timedOut: false }),
      },
      start: {},
      stdin,
      stdout: { columns, write: (data: string) => terminal.write(data) },
      color: false,
      version: "9.9.9",
    });
    // the screen without what is only spaces at the end of a line
    const screen = () =>
      terminal
        .screen()
        .map((line) => line.trimEnd())
        .join("\n");
    const send = (text: string) => void stdin.write(text);
    const waitFor = async (what: string, condition: () => boolean) => {
      for (const end = Date.now() + 8_000; !condition(); ) {
        assert.ok(Date.now() < end, `${what}; the screen:\n${screen()}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    return { terminal, running, send, screen, waitFor };
  }

  it("/help shows every command with its whole usage and what it does", async () => {
    const app = launch(160);
    let left = false;
    void app.running.then(() => (left = true));
    try {
      await app.waitFor("never started", () => app.screen().includes("sakuracode"));
      app.send("/help\r");
      await app.waitFor("no help", () => app.terminal.text().includes("While the agent works"));
      const words = app.terminal.text().replace(/[│\s]+/g, " ");
      for (const { usage, summary } of COMMANDS) {
        // a long usage is wrapped inside its cell, so its words are looked for, and the summary behind the first ones
        for (const word of usage.split(" ")) assert.ok(words.includes(word), `${usage}: "${word}" is not shown`);
        for (const word of summary.split(" ")) assert.ok(words.includes(word), `${usage}: "${summary}" is not shown whole`);
      }
    } finally {
      while (!left) {
        app.send("\u0003");
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
  });

  it("has a line here for every command", () => {
    assert.deepEqual(Object.keys(EXPECTED).sort(), COMMANDS.map((command) => command.name).sort());
  });

  for (const [position, command] of COMMANDS.entries()) {
    it(`/${command.name}: chosen in the list with the arrows, Enter runs this one${EXPECTED[command.name]?.list ? ", and Esc closes its list" : ""}`, async () => {
      const app = launch();
      let left = false;
      void app.running.then(() => (left = true));
      const { shows, list } = EXPECTED[command.name]!;
      try {
        await app.waitFor("never started", () => app.screen().includes("sakuracode"));
        app.send("/");
        await app.waitFor("no list of commands", () => app.screen().includes("› /help"));
        // the short way round, as a person would
        const steps = position <= COMMANDS.length / 2 ? DOWN.repeat(position) : UP.repeat(COMMANDS.length - position);
        app.send(steps);
        await app.waitFor("the row is not marked", () => app.screen().includes(`› /${command.name} `));
        app.send("\r");
        if (command.name === "exit") return await app.waitFor("did not leave", () => left);
        await app.waitFor(`/${command.name} did not run`, () => shows.test(app.screen()) && !app.screen().includes("› /help"));
        assert.doesNotMatch(app.screen(), /✗/, "no error for choosing a command from the list");
        assert.equal(LIST.test(app.screen()), list === true, app.screen());
        if (list) {
          app.send(ESC);
          await app.waitFor("Esc did not bring the prompt back", () => !LIST.test(app.screen()) && /^›$/m.test(app.screen()));
          assert.doesNotMatch(app.screen(), /ℹ|✗/, "leaving with Esc changes nothing");
        }
      } finally {
        while (!left) {
          app.send("\u0003");
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
      }
    });
  }
});
