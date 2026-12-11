// The shell module on this machine, with real bash: what carries from one command to the next, the move to the background, and what is left running.
// Kind of test: simulated world (real processes, no model).
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createShell, listJobs, stopJob } from "../../src/shell/index.ts";
import type { Shell } from "../../src/shell/index.ts";

let dir: string;
let jobsDir: string;
let shell: Shell;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shell-test-"));
  jobsDir = join(dir, "jobs");
  shell = createShell({ cwd: dir, jobsDir, killGraceMs: 300 });
});
afterEach(async () => {
  for (const job of listJobs(jobsDir)) await stopJob(jobsDir, job.id);
  await shell.dispose();
  for (let waited = 0; waited < 40 && listJobs(jobsDir).some((job) => job.running); waited++) await sleep(100);
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("a command in a shell of its own, started where the last one ended", () => {
  it("returns the output and the exit code", async () => {
    expect(await shell.exec("echo hi; exit 3", {})).toEqual({ exitCode: 3, output: "hi\n", timedOut: false });
  });

  it("carries the directory, the exported variables and the functions to the next command", async () => {
    await shell.exec("mkdir sub && cd sub && export KEPT=yes && greet() { echo hello $1; }", {});
    const next = await shell.exec('pwd; echo "$KEPT"; greet you', {});
    expect(next.output).toBe(`${await realDir(join(dir, "sub"))}\nyes\nhello you\n`);
  });

  it("does not carry a variable that was not exported (said in the tool text), and carries an unset", async () => {
    await shell.exec("export GONE=1; plain=2", {});
    expect((await shell.exec('echo "[$plain]$GONE"', {})).output).toBe("[]1\n");
    await shell.exec("unset GONE", {});
    expect((await shell.exec('echo "[$GONE]"', {})).output).toBe("[]\n");
  });

  it("carries values with newlines, quotes, dollars and backslashes whole", async () => {
    const value = 'line1\nit\'s "quoted" $HOME \\back `tick`   ';
    await shell.exec(`export ODD=${shellQuote(value)}`, {});
    expect((await shell.exec('printf %s "$ODD"', {})).output).toBe(value);
  });

  it("starts the next command in the directory the failed one left", async () => {
    await shell.exec("mkdir a; cd a; false", {});
    expect((await shell.exec("basename $PWD", {})).output).toBe("a\n");
  });

  it("an explicit cwd moves the shell there, as a person's cd would", async () => {
    await shell.exec("mkdir there", {});
    await shell.exec("true", { cwd: join(dir, "there") });
    expect((await shell.exec("basename $PWD", {})).output).toBe("there\n");
  });

  it("reads what a command prints once, however often it is looked at while it runs", async () => {
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      const result = await shell.exec("echo a; sleep 0.25; echo b", { onOutput: (text) => seen.push(text) });
      expect(result.output).toBe("a\nb\n");
    }
    expect(seen.every((text) => ["a\n", "a\nb\n"].includes(text))).toBe(true);
  });

  it("gives a command no input to read", async () => {
    expect((await shell.exec("cat; echo done", {})).output).toBe("done\n");
  });
});

describe("a command that runs past its limit", () => {
  it("is interrupted by default, with its output so far and a note, and the state it had is kept", async () => {
    const result = await shell.exec("cd /; echo early; sleep 30", { timeoutMs: 400 });
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("early");
    expect(result.output).toContain("Still running after 0.4 seconds: interrupted");
    expect((await shell.exec("pwd", {})).output).toBe("/\n");
  });

  it("is stopped with everything it started (a child that ignores the interrupt too)", async () => {
    const marker = join(dir, "child.pid");
    await shell.exec(`(trap '' INT TERM; sh -c 'echo $$ > ${marker}; exec sleep 30') & sleep 30`, { timeoutMs: 400 });
    await sleep(2200);
    const pid = Number((await readFile(marker, "utf8")).trim());
    expect(alive(pid)).toBe(false);
  });

  it("moves to the background when asked: not interrupted, a handle is returned, the command ends by itself", async () => {
    const result = await shell.exec("echo start; sleep 1; echo finish", { timeoutMs: 300, onTimeout: "background" });
    expect(result.timedOut).toBe(false);
    expect(result.output).toContain("start");
    const job = result.background;
    expect(job).toBeDefined();
    expect(alive(job!.pid)).toBe(true);
    const final = await job!.wait();
    expect(final.exitCode).toBe(0);
    expect(final.output).toBe("start\nfinish\n");
    expect(job!.finished).toBe(true);
    expect(await readFile(job!.outputFile, "utf8")).toBe("start\nfinish\n");
  });

  it("lets the next command run at once, in the same directory with the same exports", async () => {
    await shell.exec("mkdir w; cd w; export E=1", {});
    const moved = await shell.exec("sleep 2", { timeoutMs: 200, onTimeout: "background" });
    const next = await shell.exec("basename $PWD; echo $E", {});
    expect(next.output).toBe("w\n1\n");
    expect(alive(moved.background!.pid)).toBe(true);
  });

  it("a moved command does not change the state the next commands have, not even when it ends later", async () => {
    await shell.exec("export WHO=first", {});
    const moved = await shell.exec("sleep 0.6; cd /; export WHO=moved", { timeoutMs: 200, onTimeout: "background" });
    await shell.exec("export WHO=second", {});
    await moved.background!.wait();
    const next = await shell.exec("echo $WHO; pwd", {});
    expect(next.output).toBe(`second\n${await realDir(dir)}\n`);
  });

  it("what a moved command prints later never shows in the output of a later command", async () => {
    const moved = await shell.exec("sleep 0.5; echo LATE", { timeoutMs: 150, onTimeout: "background" });
    const during = await shell.exec("sleep 1; echo mine", {});
    expect(during.output).toBe("mine\n");
    expect((await moved.background!.wait()).output).toBe("LATE\n");
  });

  it("an explicit timeout of the model still stops the command (the move is only for the default limit)", async () => {
    const result = await shell.exec("sleep 30", { timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(result.background).toBeUndefined();
  });

  it("the abort signal stops a foreground command", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const result = await shell.exec("echo a; sleep 30", { signal: controller.signal });
    expect(result.output).toContain("a");
    expect(result.output).toContain("[Interrupted.]");
  });
});

describe("what is left running, and what is not", () => {
  it("dispose stops a command in the foreground and leaves a moved one running", async () => {
    const moved = await shell.exec("sleep 30", { timeoutMs: 150, onTimeout: "background" });
    const running = shell.exec("sleep 30", {});
    await sleep(300);
    await shell.dispose();
    await sleep(1200);
    expect(alive(moved.background!.pid)).toBe(true);
    expect((await running).exitCode).not.toBe(0);
  });

  it("a command started in the background is left running at dispose too, and its output goes on into its file", async () => {
    const job = shell.spawn("sleep 0.6; echo after-dispose", {});
    await sleep(100);
    await shell.dispose();
    await sleep(1200);
    expect(await readFile(job.outputFile, "utf8")).toBe("after-dispose\n");
  });

  it("a moved command keeps writing after the process that started it is gone (output is a file, not a pipe)", async () => {
    // the pipe finding of docs/70: a job that prints into our pipe dies with us; into a file it does not
    const job = shell.spawn("sleep 0.5; echo line; sleep 0.3; echo done > marker.txt", {});
    await sleep(100);
    expect(alive(job.pid)).toBe(true);
    await job.wait();
    expect(await readFile(join(dir, "marker.txt"), "utf8")).toBe("done\n");
  });

  it("lists moved and background commands with what is needed to find them again, and drops the ended ones from the live list", async () => {
    const moved = await shell.exec("sleep 30", { timeoutMs: 150, onTimeout: "background" });
    const spawned = shell.spawn("sleep 30", {});
    const live = listJobs(jobsDir).filter((job) => job.running);
    expect(live.map((job) => job.pid).sort()).toEqual([moved.background!.pid, spawned.pid].sort());
    expect(live[0]).toMatchObject({ command: "sleep 30", output: expect.any(String) });
    spawned.kill();
    await spawned.wait();
    expect(
      listJobs(jobsDir)
        .filter((job) => job.running)
        .map((job) => job.pid),
    ).toEqual([moved.background!.pid]);
  });

  it("stops a listed job and everything it started, and refuses when the process is not the one that was recorded", async () => {
    const moved = await shell.exec("sleep 30", { timeoutMs: 150, onTimeout: "background" });
    const [job] = listJobs(jobsDir).filter((entry) => entry.running);
    expect(await stopJob(jobsDir, "no-such-id")).toBe(false);
    expect(await stopJob(jobsDir, job!.id, { expectedStart: "a different start time" })).toBe(false);
    expect(alive(moved.background!.pid)).toBe(true);
    expect(await stopJob(jobsDir, job!.id)).toBe(true);
    await moved.background!.wait();
    expect(alive(moved.background!.pid)).toBe(false);
  });

  it("a foreground command that has ended leaves nothing in the list", async () => {
    await shell.exec("true", {});
    expect(listJobs(jobsDir).filter((job) => job.running)).toEqual([]);
  });
});

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}
async function realDir(path: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(path);
}
