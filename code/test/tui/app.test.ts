import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runTui } from "../../src/tui/app.ts";
import { DEFAULT_SETTINGS } from "../../src/config.ts";
import type { Settings } from "../../src/config.ts";
import { createSessionStore } from "../../src/session-store.ts";
import { makeSandbox } from "../support/harness.ts";
import type { Sandbox } from "../support/harness.ts";
import { scriptedClient } from "../support/scripted-client.ts";
import type { Script } from "../support/scripted-client.ts";
import type { PermissionName } from "../../src/permissions.ts";
import { VirtualTerminal } from "../support/vt.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function launch(sandbox: Sandbox, script: Script, start: { resume?: string } = {}, columns = 80, permissions: PermissionName = "full-access", settings: Partial<Settings> = {}) {
  const terminal = new VirtualTerminal(columns);
  const stdin = new PassThrough();
  const stdout = Object.assign({ columns, write: (data: string) => terminal.write(data) });
  const store = createSessionStore(join(sandbox.directory, "sessions"));
  const running = runTui({
    controller: { settings: { ...DEFAULT_SETTINGS, permissions, ...settings }, cwd: sandbox.directory, home: undefined, env: {}, store, clients: { agent: scriptedClient(script) } },
    start,
    stdin,
    stdout,
    color: false,
    version: "9.9.9",
  });
  const send = async (text: string, wait = 60) => {
    stdin.write(text);
    await sleep(wait);
  };
  const waitFor = async (predicate: () => boolean, timeoutMs = 4000) => {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error(`timed out; screen:\n${terminal.text()}`);
      await sleep(20);
    }
  };
  return { terminal, send, waitFor, running, store };
}

describe("tui", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  it("shows the banner, takes a prompt, renders the Markdown reply and leaves with Ctrl-C twice", async () => {
    const app = launch(sandbox, [{ text: "# Result\n\nThere are **two** items:\n\n- one\n- two" }]);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    assert.match(app.terminal.text(), /v9\.9\.9/);
    await app.send("list things\r");
    await app.waitFor(() => app.terminal.text().includes("• two"));
    const screen = app.terminal.text();
    assert.match(screen, /› list things/);
    assert.match(screen, /• Result/);
    assert.match(screen, /There are two items:/);
    assert.ok(!screen.includes("**"), "Markdown markers are rendered, not shown");
    assert.match(screen, /context left/);
    await app.send("\u0003");
    assert.match(app.terminal.text(), /Press Ctrl-C again to leave/);
    await app.send("\u0003");
    assert.equal(await app.running, 0);
    assert.match(app.terminal.text(), /Resume it with:\n {2}sakuracode resume/);
  });

  it("Shift+Tab changes the review mode and shows it; it is ignored while the command popup is open", async () => {
    const app = launch(sandbox, []);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    assert.match(app.terminal.text(), /full-access/);
    await app.send("\u001b[Z");
    await app.waitFor(() => app.terminal.text().includes("Permissions: auto (Shift+Tab to change)"));
    await app.send("\u001b[Z");
    await app.waitFor(() => app.terminal.text().includes("Permissions: strict (Shift+Tab to change)"));
    await app.send("/com");
    await app.send("\u001b[Z");
    assert.ok(!app.terminal.text().includes("Permissions: read-only"), app.terminal.text());
    await app.send("\u0003\u0003");
    await app.send("\u0003");
    await app.running;
  });

  it("shows a slash popup and completes with Tab", async () => {
    const app = launch(sandbox, []);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    await app.send("/com");
    assert.match(app.terminal.text(), /\/compact/);
    await app.send("\t");
    assert.match(app.terminal.text(), /› \/compact/);
    await app.send("\u0003\u0003");
    await app.send("\u0003");
    await app.running;
  });

  it("Enter runs the command that was typed, not a longer name; one that needs an argument waits for it in the prompt", async () => {
    const app = launch(sandbox, [{ text: "INIT_RAN" }]);
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("/\u001b[B\u001b[B"); // the row that was selected before more was typed does not count
      await app.send("in"); // painted before Enter
      await app.send("\r");
      await app.waitFor(() => app.terminal.text().includes("/in <duration> <prompt>"));
      assert.ok(app.terminal.screen().some((line) => line.trimEnd() === "› /in"));
      await app.send("20m look again\r");
      await app.waitFor(() => app.terminal.text().includes("Scheduled job 1: in 20m"));
      await app.send("/ren\r");
      await app.send("Parser work\r");
      await app.waitFor(() => app.terminal.text().includes('Session renamed to "Parser work"'));
      assert.ok(!app.terminal.text().includes("INIT_RAN"));
    } finally {
      await app.send("\u0003\u0003");
      await app.running;
    }
  });

  it("Enter runs the command that was chosen with the arrows, not the first of the list", async () => {
    const app = launch(sandbox, []);
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("/re");
      await app.send("\u001b[B");
      await app.waitFor(() => app.terminal.screen().some((line) => line.startsWith("› /resume")));
      await app.send("\r");
      await app.waitFor(() => app.terminal.text().includes("There are no earlier sessions to resume."));
    } finally {
      await app.send("\u0003\u0003");
      await app.send("\u0003");
      await app.running;
    }
  });

  it("/redaction opens a list with what each row means, and Enter applies it", async () => {
    const app = launch(sandbox, []);
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("/redaction\r");
      await app.waitFor(() => app.terminal.text().includes("Enter select"));
      assert.ok(
        app.terminal.screen().some((line) => /^› off {2,}\S/.test(line)),
        app.terminal.text(),
      );
      await app.send("\u001b[A\r");
      await app.waitFor(() => app.terminal.text().includes("Redaction is on."));
    } finally {
      await app.send("\u0003\u0003");
      await app.running;
    }
  });

  it("selects thinking with arrows and Enter, and Escape leaves the selection unchanged", async () => {
    const app = launch(sandbox, [], {}, 80, "full-access", {
      thinking: "medium",
      providers: { scripted: { baseUrl: "https://example.test", model: "faux", keyEnv: "TEST_KEY", contextWindow: 100_000, compat: "commandcode-deepseek" } },
    });
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("/thinking\r");
      await app.waitFor(() => app.terminal.text().includes("Enter select"));
      await app.send("\u001b[B\r");
      await app.waitFor(() => app.terminal.text().includes("Thinking: high. The conversation continues."));
      assert.equal((await app.store.find("last"))?.thinking, "high");
      await app.send("/thinking\r");
      await app.waitFor(() => app.terminal.text().includes("Enter select"));
      await app.send("\u001b[B\u001b");
      assert.equal((await app.store.find("last"))?.thinking, "high");
    } finally {
      await app.send("\u0003\u0003");
      await app.running;
    }
  });

  it("shows live command output before the command can finish", async () => {
    const app = launch(sandbox, [
      { toolCalls: [{ name: "bash", id: "stream", args: { command: "printf EARLY_STREAM; while [ ! -f release ]; do sleep 0.01; done; printf LATE_STREAM", timeout: 2 } }] },
      { text: "STREAM_FINISHED" },
    ]);
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("run it\r");
      await app.waitFor(() => app.terminal.screen().some((line) => line.trim() === "EARLY_STREAM"));
      await writeFile(join(sandbox.directory, "release"), "ok");
      await app.waitFor(() => app.terminal.text().includes("• STREAM_FINISHED"));
      assert.match(app.terminal.text(), /EARLY_STREAMLATE_STREAM/);
    } finally {
      await app.send("\u0003");
      await app.send("\u0003\u0003");
      await app.running;
    }
  });

  it("shows an arrow-key approval picker and executes only after Enter, ignoring typed or pasted y/n", async () => {
    const marker = join(sandbox.directory, "marker.txt");
    const app = launch(sandbox, [{ toolCalls: [{ name: "bash", id: "b1", args: { command: "echo approved > marker.txt" } }] }, { text: "done" }], {}, 80, "manual");
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("write a marker\r");
      await app.waitFor(() => app.terminal.text().includes("↑/↓ choose"));
      assert.match(app.terminal.text(), /echo approved > marker.txt/);
      await app.send("\u001b[200~y\u001b[201~");
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      await app.send("y");
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      await app.send("\u001b[B");
      assert.match(app.terminal.screen().join("\n"), /› Reject/);
      await app.send("\u001b[A\r");
      await app.waitFor(() => app.terminal.text().includes("• done"));
      assert.equal(await readFile(marker, "utf8"), "approved\n");
    } finally {
      await app.send("\u0003\u0003");
      await app.send("\u0004");
      await app.running;
    }
  });

  it("Esc cancels a working agent", async () => {
    const app = launch(sandbox, [{ hang: true }]);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    await app.send("do a long thing\r");
    await app.waitFor(() => app.terminal.text().includes("Working ("));
    await app.send("\u001b");
    await app.waitFor(() => app.terminal.text().includes("Run cancelled."));
    assert.ok(!app.terminal.text().includes("Working ("));
    await app.send("\u0003\u0003");
    await app.send("\u0003");
    await app.running;
  });

  it("a line typed during a run is shown as steering, then delivered", async () => {
    const app = launch(sandbox, (_request, index) => (index === 0 ? { toolCalls: [{ name: "bash", args: { command: "sleep 0.5" } }] } : { text: "adjusted" }));
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    await app.send("begin\r");
    await app.waitFor(() => app.terminal.text().includes("Working ("));
    await app.send("please change course\r", 120);
    assert.match(app.terminal.text(), /↳ steering: please change course/);
    await app.waitFor(() => app.terminal.text().includes("• adjusted"));
    assert.match(app.terminal.text(), /› please change course/);
    await app.send("\u0003\u0003");
    await app.send("\u0003");
    await app.running;
  });

  it("the working time goes on when a message is steered and delivered, and a new prompt starts at 0", async () => {
    const app = launch(sandbox, (_request, index) =>
      index === 0
        ? { toolCalls: [{ name: "bash", args: { command: "sleep 2.2" } }] }
        : index === 1
          ? { toolCalls: [{ name: "bash", args: { command: "sleep 0.6" } }] }
          : index === 2
            ? { text: "all done" }
            : { hang: true },
    );
    const seconds = () => Number(/Working \((\d+)s\)/.exec(app.terminal.text())?.[1] ?? -1);
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("begin\r");
      await app.waitFor(() => seconds() >= 1);
      await app.send("change course\r", 120);
      assert.match(app.terminal.text(), /↳ steering: change course/);
      assert.ok(seconds() >= 1, app.terminal.text());
      await app.waitFor(() => app.terminal.text().includes("› change course"));
      await sleep(100);
      assert.ok(seconds() >= 2, app.terminal.text());
      await app.waitFor(() => app.terminal.text().includes("• all done"));
      await app.waitFor(() => seconds() === -1);
      await app.send("another\r", 150);
      assert.equal(seconds(), 0, app.terminal.text());
    } finally {
      await app.send("\u001b", 200);
      await app.send("\u0003\u0003");
      await app.send("\u0003");
      await app.running;
    }
  });

  it("the working time is right after every action during a run, also when the clock of the machine is changed", async () => {
    const app = launch(sandbox, (_request, index) =>
      index === 0
        ? { toolCalls: [{ name: "bash", args: { command: "sleep 7" } }] }
        : index === 1
          ? { toolCalls: [{ name: "bash", args: { command: "sleep 1" } }] }
          : index < 5
            ? { text: `reply ${index}` }
            : { hang: true },
    );
    const shown = () => Number(/Working \((-?\d+)s\)/.exec(app.terminal.text())?.[1] ?? Number.NaN);
    const realNow = Date.now;
    let began = 0;
    const check = (action: string) => {
      const passed = (performance.now() - began) / 1000;
      assert.ok(Math.abs(shown() - passed) <= 2, `after ${action}: ${shown()}s shown, ${passed.toFixed(1)}s passed\n${app.terminal.text()}`);
    };
    const actions: Array<[string, () => unknown]> = [
      ["typing", () => app.send("some text")],
      ["clearing the line", () => app.send("\u0015")],
      ["steering", () => app.send("change course\r")],
      ["queueing with Command-Enter", () => app.send("later one\u001b[13;9u")],
      ["queueing with Tab", () => app.send("later two\t")],
      ["another review mode", () => app.send("\u001b[Z")],
      ["/status", () => app.send("/status\r")],
      ["a command that is refused during a run", () => app.send("/new\r")],
      ["a shell command", () => app.send("!echo hi\r")],
      ["the clock set back by an hour", () => (Date.now = () => realNow() - 3_600_000)],
      ["the clock set forward by a day", () => (Date.now = () => realNow() + 86_400_000)],
      ["the clock set right again", () => (Date.now = realNow)],
    ];
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      began = performance.now();
      await app.send("begin\r");
      await app.waitFor(() => shown() >= 2);
      for (const [name, act] of actions) {
        await act();
        await sleep(200);
        check(name);
      }
      await app.waitFor(() => app.terminal.text().includes("› change course"), 9000);
      await sleep(200);
      check("the delivery of the steered message");
      await app.waitFor(() => app.terminal.text().includes("• reply 4"));
      await app.waitFor(() => Number.isNaN(shown()));
      for (const name of ["a new prompt", "a new prompt after a cancelled one"]) {
        began = performance.now();
        await app.send("another\r", 1300);
        check(name);
        await app.send("\u001b");
        await app.waitFor(() => Number.isNaN(shown()));
      }
    } finally {
      Date.now = realNow;
      await app.send("\u001b", 200);
      await app.send("\u0003\u0003");
      await app.send("\u0003");
      await app.running;
    }
  });

  it("Command-Enter queues a message during a run, and sends it while idle", async () => {
    const app = launch(sandbox, (_request, index) => (index === 0 ? { toolCalls: [{ name: "bash", args: { command: "sleep 0.5" } }] } : { text: `reply ${index}` }));
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("begin\u001b[13;9u");
      await app.waitFor(() => app.terminal.text().includes("Working ("));
      await app.send("and then this\u001b[13;9u", 120);
      assert.match(app.terminal.text(), /↳ queued: and then this/);
      await app.waitFor(() => app.terminal.text().includes("• reply 2"));
    } finally {
      await app.send("\u001b", 200);
      await app.send("\u0003\u0003");
      await app.send("\u0003");
      await app.running;
    }
  });

  it("Command-Enter right after Enter still queues: the message waits until the first work is done", async () => {
    const asked: string[] = [];
    const app = launch(sandbox, (request, index) => {
      asked.push(JSON.stringify(request.messages));
      return index === 0 ? { toolCalls: [{ name: "bash", args: { command: "sleep 0.2" } }] } : { text: `reply ${index}` };
    });
    try {
      await app.waitFor(() => app.terminal.text().includes("sakuracode"));
      await app.send("begin\rand then this\u001b[13;9u");
      await app.waitFor(() => app.terminal.text().includes("• reply 2"));
      assert.ok(!asked[1]!.includes("and then this"), "not before the work was done");
      assert.ok(asked[2]!.includes("and then this"));
    } finally {
      await app.send("\u001b", 200);
      await app.send("\u0003\u0003");
      await app.send("\u0003");
      await app.running;
    }
  });

  it("Esc twice on an empty prompt takes the last message back into the prompt", async () => {
    const app = launch(sandbox, [{ text: "an answer" }]);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    await app.send("first message\r");
    await app.waitFor(() => app.terminal.text().includes("• an answer"));
    await app.send("\u001b", 100);
    assert.match(app.terminal.text(), /Press Esc again to edit your previous message/);
    await app.send("\u001b", 300);
    await app.waitFor(() => app.terminal.text().includes("Went back to before your last message"));
    assert.ok(
      app.terminal.lines().some((line) => line === "› first message"),
      "the message is back in the prompt",
    );
    await app.send("\u0003"); // clears the prompt
    await app.send("\u0004");
    await app.running;
  });

  it("a pasted image path becomes an @mention in the prompt", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(sandbox.directory, "drop.png"), "x");
    const app = launch(sandbox, []);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    await app.send(`\u001b[200~${join(sandbox.directory, "drop.png")}\u001b[201~`, 150);
    const screen = app.terminal.text();
    await app.send("\u0003");
    await app.send("\u0004");
    await app.running;
    assert.ok(screen.includes("› @") && screen.replace(/\n\s*/g, "").includes("drop.png"), screen);
  });

  it("a big paste shows as a placeholder, is sent in full, and a long message is cut in the transcript", async () => {
    const received: string[] = [];
    const app = launch(sandbox, (request) => {
      const last = request.messages.filter((message) => message.role === "user").at(-1);
      received.push(last?.content.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "");
      return { text: "got it" };
    });
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    const body = Array.from({ length: 40 }, (_, index) => `line number ${index}`).join("\n");
    await app.send(`summarise: \u001b[200~${body}\u001b[201~`, 150);
    const composer = app.terminal.text();
    assert.match(composer, new RegExp(`› summarise: \\[Pasted Content ${body.length} chars\\]`));
    assert.ok(!composer.includes("line number 7"), "the paste is not shown in the composer");
    await app.send("\r");
    await app.waitFor(() => app.terminal.text().includes("• got it"));
    assert.equal(received[0], `summarise: ${body}`);
    const screen = app.terminal.text();
    assert.match(screen, /… \+\d+ lines/);
    await app.send("\u001b[A", 100); // history recall
    assert.match(app.terminal.text(), /\[Pasted Content/);
    await app.send("\u0003");
    await app.send("\u0004");
    await app.running;
  });

  it("limits a long typed message in the composer and marks the hidden lines", async () => {
    const app = launch(sandbox, []);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    for (let index = 0; index < 30; index += 1) await app.send(`row ${index}${index < 29 ? "\u001b[13;2u" : ""}`, 5);
    await app.send("", 100);
    const screen = app.terminal.text();
    assert.match(screen, /… \+\d+ lines/);
    assert.ok(screen.includes("row 29"), "the row with the cursor is visible");
    assert.ok(!screen.includes("row 2\n"), "the top rows are hidden");
    await app.send("\u0003");
    await app.send("\u0003");
    await app.send("\u0003");
    await app.running;
  });

  it("/status prints a table of facts", async () => {
    const app = launch(sandbox, []);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    await app.send("/status\r", 200);
    await app.waitFor(() => app.terminal.text().includes("Permissions"));
    assert.match(app.terminal.text(), /not restricted/);
    await app.send("\u0003\u0003");
    await app.send("\u0003");
    await app.running;
  });

  it("resumes an earlier session through the picker", async () => {
    const first = launch(sandbox, [{ text: "first answer" }]);
    await first.waitFor(() => first.terminal.text().includes("sakuracode"));
    await first.send("remember the topic\r");
    await first.waitFor(() => first.terminal.text().includes("first answer"));
    await first.send("\u0004");
    await first.running;

    const second = launch(sandbox, []);
    await second.waitFor(() => second.terminal.text().includes("sakuracode"));
    await second.send("/resume\r", 200);
    await second.waitFor(() => second.terminal.text().includes("Resume a session"));
    assert.match(second.terminal.text(), /remember the topic/);
    await second.send("\r", 200);
    await second.waitFor(() => second.terminal.text().includes("Resumed remember the topic"));
    assert.match(second.terminal.text(), /• first answer/);
    await second.send("\u0004");
    await second.running;
  });

  it("keeps the layout at a narrow width", async () => {
    const app = launch(sandbox, [{ text: "A reasonably long line of text that has to wrap in a small terminal window." }], {}, 36);
    await app.waitFor(() => app.terminal.text().includes("sakuracode"));
    await app.send("hi\r");
    await app.waitFor(() => app.terminal.text().includes("window."));
    for (const line of app.terminal.lines()) assert.ok(line.length <= 40, line);
    await app.send("\u0004");
    await app.running;
  });
});
