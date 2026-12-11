import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openAgentSession } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { listJobs } from "../src/framework.ts";
import { exitCodeFor, runExec } from "../src/exec-mode.ts";
import type { ExecOptions } from "../src/exec-mode.ts";
import { createSessionStore } from "../src/session-store.ts";
import { makeSandbox } from "./support/harness.ts";
import type { Sandbox } from "./support/harness.ts";
import { scriptedClient } from "./support/scripted-client.ts";
import type { Script } from "./support/scripted-client.ts";

/** The running tasks of every conversation under a root (what the test left behind). */
function runningIn(root: string): Array<{ id: string; directory: string }> {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      listJobs(join(root, entry.name))
        .filter((job) => job.running)
        .map((job) => ({ id: job.id, directory: join(root, entry.name) })),
    );
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { stdout: { write: (text: string) => void out.push(text) }, stderr: { write: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

describe("exec mode", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  const run = async (script: Script, options: Partial<ExecOptions> = {}) => {
    const io = capture();
    const code = await runExec(
      { prompt: "do it", json: false, render: false, quiet: false, color: false, ...options },
      {
        controller: {
          settings: { ...DEFAULT_SETTINGS, permissions: "full-access" },
          cwd: sandbox.directory,
          home: undefined,
          env: {},
          store: createSessionStore(join(sandbox.directory, "s")),
          clients: { agent: scriptedClient(script) },
        },
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    return { code, io };
  };

  it("writes the final reply to stdout as Markdown and progress to stderr", async () => {
    const { code, io } = await run([{ toolCalls: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "## Done\n\n- ran `echo hi`" }]);
    assert.equal(code, 0);
    assert.equal(io.out(), "## Done\n\n- ran `echo hi`\n");
    assert.match(io.err(), /✓ bash echo hi/);
  });

  it("renders the Markdown when asked to (a terminal)", async () => {
    const { io } = await run([{ text: "## Done\n\n- item" }], { render: true });
    assert.match(io.out(), /Done\n\n• item/);
    assert.ok(!io.out().includes("##"));
  });

  it("says at the end how many background tasks are still running, and leaves them running", async () => {
    const jobs = join(sandbox.directory, "jobs");
    process.env.SAKURA_JOBS_DIR = jobs;
    try {
      const { io } = await run([{ toolCalls: [{ name: "bash", args: { command: "sleep 31", background: true } }] }, { text: "started" }]);
      assert.match(io.err(), /1 background task is still running \(pid \d+\)\. They keep running after you leave; stop one with kill -- -PID\.\n/);
      const { stopJob } = await import("../src/framework.ts");
      const running = runningIn(jobs);
      assert.equal(running.length, 1);
      for (const job of running) await stopJob(job.directory, job.id);
    } finally {
      delete process.env.SAKURA_JOBS_DIR;
    }
  });

  it("with --json the note about tasks goes to stderr and stdout stays JSON lines; a task of another conversation is not named", async () => {
    const jobs = join(sandbox.directory, "jobs2");
    process.env.SAKURA_JOBS_DIR = jobs;
    const { stopJob, createLocalEnvironment } = await import("../src/framework.ts");
    try {
      const { io } = await run([{ toolCalls: [{ name: "bash", args: { command: "sleep 32", background: true } }] }, { text: "started" }], { json: true });
      for (const line of io.out().trim().split("\n")) JSON.parse(line); // every line of stdout is JSON
      assert.match(io.err(), /1 background task is still running/);
      for (const job of runningIn(jobs)) await stopJob(job.directory, job.id);
      // a task that runs in another conversation: it is not what this run leaves behind
      createLocalEnvironment(sandbox.directory, { jobsDir: join(jobs, "another-conversation") }).spawn("sleep 33", {});
      const second = await run([{ text: "nothing started" }]);
      assert.doesNotMatch(second.io.err(), /background task/);
      for (const job of runningIn(jobs)) await stopJob(job.directory, job.id);
    } finally {
      delete process.env.SAKURA_JOBS_DIR;
    }
  });

  it("--json writes the session line, every event and a result line", async () => {
    const { code, io } = await run([{ text: "hello", usage: { input: 100, output: 7, cacheRead: 40 } }], { json: true });
    assert.equal(code, 0);
    const lines = io
      .out()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(lines[0].type, "session");
    assert.equal(lines[0].permissions, "full-access");
    assert.ok(lines.some((line) => line.type === "run_start"));
    assert.ok(lines.some((line) => line.type === "message_end" && line.message.role === "assistant"));
    // the result line carries what the run cost, as the provider reported it
    assert.deepEqual(lines.at(-1), { type: "result", reason: "done", finalMessage: "hello", usage: { input: 100, output: 7, cacheRead: 40, cacheWrite: 0, turns: 1 } });
  });

  it("exits 1 with the error when the model fails, 2 when paused", async () => {
    const failing = await run(() => {
      throw new Error("provider exploded");
    });
    assert.equal(failing.code, 1);
    assert.match(failing.io.err(), /Error: .*provider exploded/);
    assert.equal(exitCodeFor({ reason: "paused", pause: "approval" }), 2);
    assert.equal(exitCodeFor({ reason: "cancelled" }), 130);
  });

  it("--output-last-message writes the final reply to a file", async () => {
    const file = join(sandbox.directory, "last.md");
    await run([{ text: "final words" }], { outputLastMessage: file });
    assert.equal(await readFile(file, "utf8"), "final words\n");
  });

  it("closes the session and the browser when the answer cannot be written", async () => {
    let closed = 0;
    const io = capture();
    const keeperSeen: Array<{ current?: unknown }> = [];
    await assert.rejects(
      runExec(
        { prompt: "do it", json: false, render: false, quiet: false, color: false, outputLastMessage: join(sandbox.directory, "no", "such", "dir", "last.md") },
        {
          controller: {
            settings: { ...DEFAULT_SETTINGS, permissions: "full-access" },
            cwd: sandbox.directory,
            home: undefined,
            env: {},
            store: createSessionStore(join(sandbox.directory, "s")),
            clients: { agent: scriptedClient([{ text: "words" }]) },
            openSession: async (request) => {
              keeperSeen.push(request.browserKeeper!);
              request.browserKeeper!.current = { plugin: { name: "browser", setup() {} }, close: async () => void closed++ };
              return openAgentSession(request);
            },
          },
          stdout: io.stdout,
          stderr: io.stderr,
        },
      ),
      /ENOENT/,
    );
    assert.equal(closed, 1);
  });

  it("--quiet leaves stderr empty", async () => {
    const { io } = await run([{ toolCalls: [{ name: "bash", args: { command: "true" } }] }, { text: "ok" }], { quiet: true });
    assert.equal(io.err(), "");
  });

  it("a cancel from outside ends the run with 130", async () => {
    const io = capture();
    let cancel: () => void = () => undefined;
    const running = runExec(
      { prompt: "wait", json: false, render: false, quiet: true, color: false },
      {
        controller: {
          settings: { ...DEFAULT_SETTINGS, permissions: "full-access" },
          cwd: sandbox.directory,
          home: undefined,
          env: {},
          store: createSessionStore(join(sandbox.directory, "s")),
          clients: { agent: scriptedClient([{ hang: true }]) },
        },
        stdout: io.stdout,
        stderr: io.stderr,
        onCancelable: (fn) => (cancel = fn),
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    cancel();
    assert.equal(await running, 130);
    assert.match(io.err(), /Cancelled/);
  });
});
