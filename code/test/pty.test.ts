// The real binary in a real pseudo-terminal, driven by keystrokes, with a scripted model. What it wrote is replayed on a
// virtual terminal, so the checks are about what a user would see.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { makeSandbox } from "./support/harness.ts";
import type { Sandbox } from "./support/harness.ts";
import { VirtualTerminal } from "./support/vt.ts";

const driver = new URL("./pty/drive.py", import.meta.url).pathname;
const binary = new URL("../bin/sakuracode.mjs", import.meta.url).pathname;
const hasPython = spawnSync("python3", ["--version"]).status === 0;

describe("real terminal", { skip: !hasPython && "python3 is needed for the pseudo-terminal" }, () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
    await mkdir(join(sandbox.directory, "work"));
  });
  afterEach(() => sandbox.cleanup());

  async function session(turns: unknown[], steps: unknown[], extraArgs: string[] = [], permissions: string[] = ["--permissions", "full-access"]) {
    const scriptFile = join(sandbox.directory, "script.json");
    const stepsFile = join(sandbox.directory, "steps.json");
    const outputFile = join(sandbox.directory, "out.bin");
    await writeFile(scriptFile, JSON.stringify(turns));
    const reviewerFile = join(sandbox.directory, "reviewer.json");
    await writeFile(reviewerFile, JSON.stringify([{ text: '{"risk_level":"low","user_authorization":"medium","outcome":"allow","rationale":"listing a directory"}' }]));
    await writeFile(stepsFile, JSON.stringify(steps));
    const result = spawnSync(
      "python3",
      ["-I", driver, stepsFile, outputFile, "80", "24", join(sandbox.directory, "work"), "--", process.execPath, "--disable-warning=ExperimentalWarning", binary, ...permissions, ...extraArgs],
      {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: sandbox.directory,
          TERM: "xterm-256color",
          SAKURA_HOME: join(sandbox.directory, "home"),
          SAKURA_JOBS_DIR: join(sandbox.directory, "jobs"),
          SAKURACODE_FAUX_SCRIPT: scriptFile,
          SAKURACODE_FAUX_REVIEWER: reviewerFile,
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const terminal = new VirtualTerminal(80, 24);
    terminal.write((await readFile(outputFile)).toString("utf8"));
    return { status: result.status, stderr: result.stderr, terminal, screen: terminal.text() };
  }

  it("keeps the prompt and the status line on the bottom rows from the start and while output arrives", async () => {
    const run = await session([{ text: "short **answer**" }], [{ expect: "sakuracode" }, { sleep: 0.5 }, { send: "hello\r" }, { expect: "short answer", timeout: 15 }, { sleep: 0.5 }]);
    const screen = run.terminal.screen();
    assert.equal(screen.length, 24);
    assert.match(screen[23]!, /context left|deepseek|opencode|scripted|·/, screen.join("\n"));
    assert.match(screen[22]!, /^›/);
    assert.match(screen[21]!, /^─+$/);
    assert.ok(
      screen.slice(0, 8).some((line) => line.includes("sakuracode")),
      "the banner stays at the top",
    );
    assert.ok(screen.some((line) => line.includes("• short answer")));
  });

  it("shows a big paste as a placeholder and sends all of it", async () => {
    const body = Array.from({ length: 60 }, (_, index) => `pasted line ${index}`).join("\n");
    const run = await session(
      [{ text: "seen" }],
      [
        { expect: "sakuracode" },
        { sleep: 0.5 },
        { send: `\u001b[200~${body}\u001b[201~` },
        { expect: "Pasted Content", timeout: 8 },
        { sleep: 0.3 },
        { send: "\r" },
        { expect: "• seen", timeout: 15 },
        { sleep: 0.5 },
      ],
    );
    assert.notEqual(run.status, 3, "the placeholder appeared in the composer");
    assert.ok(run.screen.includes("pasted line 0"), "the full text went to the transcript");
    assert.ok(!run.screen.includes("pasted line 59"), "but only its first rows");
    assert.match(run.screen, /… \+\d+ lines/, "the transcript cuts the long message");
  });

  it("full session: prompt, tool call, Markdown reply, /status, and a clean exit", async () => {
    const turns = [{ toolCalls: [{ name: "bash", args: { command: "echo made > note.txt; exit 3" } }] }, { text: "The command **failed** with exit code 3.\n\n- file: `note.txt`" }];
    const run = await session(turns, [
      { expect: "sakuracode" },
      { send: "run a failing command\r" },
      { expect: "• file: note\\.txt|note.txt", timeout: 15 },
      { sleep: 0.5 },
      { send: "/status\r" },
      { expect: "Permissions", timeout: 8 },
      { send: "\u0003" },
      { sleep: 0.3 },
      { send: "\u0003" },
      { expect: "Resume it with", timeout: 8 },
    ]);
    assert.equal(run.status, 0, `${run.stderr}\n${run.screen}`);
    assert.match(run.screen, /› run a failing command/);
    assert.match(run.screen, /✗ bash echo made > note\.txt; exit 3 \(exit 3\)/);
    assert.match(run.screen, /The command failed with exit code 3\./);
    assert.ok(!run.screen.includes("**failed**"));
    assert.match(run.screen, /\| *Permissions *\|?|Permissions/);
    assert.match(run.screen, /Resume it with:\n {2}sakuracode resume [0-9a-f-]{36}/);
    assert.equal((await readFile(join(sandbox.directory, "work", "note.txt"), "utf8")).trim(), "made");
  });

  it("Esc cancels, then the session goes on", async () => {
    const run = await session(
      [{ hang: true }, { text: "back again" }],
      [
        { expect: "sakuracode" },
        { send: "hang please\r" },
        { expect: "Working \\(" },
        { send: "\u001b" },
        { expect: "Run cancelled", timeout: 8 },
        { send: "next\r" },
        { expect: "back again", timeout: 8 },
        { send: "\u0004" },
        { expect: "Resume it with", timeout: 8 },
      ],
    );
    assert.equal(run.status, 0, `${run.stderr}\n${run.screen}`);
    assert.match(run.screen, /Run cancelled\./);
    assert.match(run.screen, /• back again/);
  });

  it("manual approval uses arrow keys and Enter in a real terminal", async () => {
    const run = await session(
      [{ toolCalls: [{ name: "bash", args: { command: "echo approved > approval.txt" } }] }, { text: "approval complete" }],
      [
        { expect: "sakuracode" },
        { send: "create the test marker\r" },
        { expect: "Approve bash\\?", timeout: 8 },
        { send: "\u001b[B" },
        { expect: "› Reject" },
        { send: "\u001b[A\r" },
        { expect: "approval complete", timeout: 8 },
        { send: "\u0004" },
        { expect: "Resume it with", timeout: 8 },
      ],
      [],
      ["--permissions", "manual"],
    );
    assert.equal(run.status, 0, `${run.stderr}\n${run.screen}`);
    assert.equal(await readFile(join(sandbox.directory, "work", "approval.txt"), "utf8"), "approved\n");
    assert.ok(!run.screen.includes("[y]"));
  });

  for (const decision of ["reject", "cancel"] as const) {
    it(`manual ${decision} does not execute the tool and leaves the terminal usable`, async () => {
      const run = await session(
        [{ toolCalls: [{ name: "bash", args: { command: "echo unexpected > approval.txt" } }] }, { text: "review settled" }, { text: "still usable" }],
        [
          { expect: "sakuracode" },
          { send: "request the marker\r" },
          { expect: "Approve bash\\?", timeout: 8 },
          { send: decision === "reject" ? "\u001b[B\r" : "\u001b[A\r" },
          { expect: decision === "reject" ? "review settled" : "Run cancelled", timeout: 8 },
          { send: "continue\r" },
          { expect: decision === "reject" ? "still usable" : "review settled", timeout: 8 },
          { send: "/exit\r" },
          { expect: "Resume it with", timeout: 8 },
        ],
        [],
        ["--permissions", "manual"],
      );
      assert.equal(run.status, 0, `${run.stderr}\n${run.screen}`);
      await assert.rejects(readFile(join(sandbox.directory, "work", "approval.txt")), { code: "ENOENT" });
    });
  }

  it("starts with a prompt given on the command line and shows the user's message", async () => {
    const run = await session([{ text: "answered" }], [{ expect: "• answered", timeout: 10 }, { send: "\u0004" }, { expect: "Resume it with", timeout: 8 }], ["tell me something"]);
    assert.equal(run.status, 0, `${run.stderr}\n${run.screen}`);
    assert.match(run.screen, /› tell me something/);
  });

  it("the defaults: review is on, and a read-only command outside the launch directory is allowed by the hard rules", async () => {
    const run = await session(
      [{ toolCalls: [{ name: "bash", args: { command: "ls /etc | head -2" } }] }, { text: "listed" }],
      [{ expect: "sakuracode" }, { send: "list /etc\r" }, { expect: "• listed", timeout: 15 }, { send: "\u0004" }, { expect: "Resume it with", timeout: 8 }],
      [],
      [],
    );
    assert.equal(run.status, 0, `${run.stderr}\n${run.screen}`);
    assert.match(run.screen, /review: {5}on \(auto\)/);
    assert.match(run.screen, /✓ bash ls \/etc \| head -2\n/);
  });

  it("Shift+Tab cycles into full-access and resuming that session reopens in auto", async () => {
    const first = await session(
      [{ text: "ran in full" }],
      [
        { expect: "sakuracode" },
        { send: "\u001b[Z" },
        { expect: "Permissions: strict", timeout: 8 },
        { send: "\u001b[Z" },
        { expect: "Permissions: read-only", timeout: 8 },
        { send: "\u001b[Z" },
        { expect: "Permissions: full-access", timeout: 8 },
        { send: "hi\r" },
        { expect: "• ran in full", timeout: 10 },
        { send: "/exit\r" },
        { expect: "Resume it with", timeout: 8 },
      ],
      [],
      [],
    );
    assert.equal(first.status, 0, `${first.stderr}\n${first.screen}`);
    assert.match(first.screen, /Permissions: full-access/);

    const second = await session([], [{ expect: "Resumed hi", timeout: 10 }, { send: "/exit\r" }], ["resume", "--last"], []);
    assert.equal(second.status, 0, `${second.stderr}\n${second.screen}`);
    assert.match(second.screen, /review: {5}on \(auto\)/);
  });

  describe("leaving with background tasks", () => {
    const startTask = (marker: string) => [{ toolCalls: [{ name: "bash", args: { command: `sleep ${marker}`, background: true } }] }, { text: "started it" }];
    const alive = (marker: string) => spawnSync("pgrep", ["-fx", `sleep ${marker}`]).status === 0;
    /** Stops the task and waits until it has written its last files, so that the sandbox is not removed under it. */
    const stop = async (marker: string) => {
      spawnSync("pkill", ["-f", `sleep ${marker}`]);
      for (let waited = 0; waited < 30 && alive(marker); waited++) await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise((resolve) => setTimeout(resolve, 400));
    };

    it("asks once when a task of this session is running, and the second try leaves, with the task still running", async () => {
      for (const key of ["\u0004", "/exit\r"]) {
        const marker = String(41000 + Math.floor(Math.random() * 900));
        const run = await session(startTask(marker), [
          { expect: "sakuracode" },
          { sleep: 0.5 },
          { send: "go\r" },
          { expect: "started it", timeout: 15 },
          { sleep: 0.5 },
          { send: key },
          { expect: "Leave again to keep them running", timeout: 10 },
          { sleep: 0.3 },
          { send: key },
          { sleep: 1 },
        ]);
        try {
          assert.equal(run.status, 0, run.screen);
          assert.match(run.screen, /Leave again to keep them running, or run \/tasks stop all first\./);
          assert.ok(alive(marker), "the task goes on after the program has ended");
        } finally {
          await stop(marker);
        }
      }
    });

    it("leaves at once when nothing runs in the background", async () => {
      const run = await session(
        [{ text: "plain answer" }],
        [{ expect: "sakuracode" }, { sleep: 0.5 }, { send: "go\r" }, { expect: "plain answer", timeout: 15 }, { sleep: 0.5 }, { send: "\u0004" }, { sleep: 1 }],
      );
      assert.equal(run.status, 0, run.screen);
      assert.doesNotMatch(run.screen, /Leave again/);
    });

    it("shows the task count in the status line while one runs, and /tasks stop all stops it so that leaving is not asked", async () => {
      const marker = String(42000 + Math.floor(Math.random() * 900));
      const run = await session(startTask(marker), [
        { expect: "sakuracode" },
        { sleep: 0.5 },
        { send: "go\r" },
        { expect: "started it", timeout: 15 },
        { sleep: 2.5 },
        { expect: "1 background", timeout: 10 },
        { send: "/tasks stop all\r" },
        { expect: "Stopped 1 background task", timeout: 10 },
        { sleep: 1 },
        { send: "\u0004" },
        { sleep: 1 },
      ]);
      try {
        assert.equal(run.status, 0, run.screen);
        assert.doesNotMatch(run.screen, /Leave again/);
        assert.ok(!alive(marker));
      } finally {
        await stop(marker);
      }
    });
  });
});
