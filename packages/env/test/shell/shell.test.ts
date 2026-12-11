// The shell module on this machine, with real bash: what carries from one command to the next, the move to the background, and what is left running.
// Kind of test: simulated world (real processes, no model).
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalMachine } from "../../src/shell/local-target.ts";
import { createShell, defaultJobsDir, listJobs, stopJob } from "../../src/shell/index.ts";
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
    expect(seen.every((text) => ["", "a\n", "a\nb\n"].includes(text))).toBe(true);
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

  it("a command that moved is marked in its directory, so its script does not save a state that this host may not be there to remove", async () => {
    const moved = await shell.exec("sleep 1.2", { timeoutMs: 200, onTimeout: "background" });
    const [job] = listJobs(jobsDir);
    expect(job).toBeDefined();
    expect((await readdir(join(jobsDir, job!.id))).includes("moved")).toBe(true);
    await moved.background!.wait();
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

describe("what the second review asked to be tested", () => {
  it("an inherited variable that a command unsets stays unset for the next command (each starts from the saved environment, not from ours)", async () => {
    process.env.SHELL_TEST_INHERITED = "from-the-parent";
    try {
      const own = createShell({ cwd: dir, jobsDir: join(dir, "inherit-jobs") });
      expect((await own.exec('echo "[$SHELL_TEST_INHERITED]"; unset SHELL_TEST_INHERITED', {})).output).toBe("[from-the-parent]\n");
      expect((await own.exec('echo "[$SHELL_TEST_INHERITED]"', {})).output).toBe("[]\n");
      await own.dispose();
    } finally {
      delete process.env.SHELL_TEST_INHERITED;
    }
  });

  it("makes the directory of its files private, also when it existed with wider rights", async () => {
    const wide = join(dir, "wide-jobs");
    await mkdir(wide, { mode: 0o755 });
    await chmod(wide, 0o755);
    const own = createShell({ cwd: dir, jobsDir: wide });
    expect((await stat(wide)).mode & 0o077).toBe(0);
    await own.dispose();
  });

  it("removes what nobody can use any more: old state files and half-written ones, ended records after a week, and leaves what is current", async () => {
    const old = new Date(Date.now() - 9 * 24 * 3600 * 1000); // a state file is removed after a week: a session that is idle for a day or two still has its state
    const week = new Date(Date.now() - 9 * 24 * 3600 * 1000);
    await mkdir(jobsDir, { recursive: true });
    await writeFile(join(jobsDir, "state-dead-1.sh"), "export X=1");
    await writeFile(join(jobsDir, "state-dead-2.sh.tmp"), "half");
    await writeFile(join(jobsDir, "state-fresh-1.sh"), "export Y=1");
    await mkdir(join(jobsDir, "ended-old"));
    await writeFile(
      join(jobsDir, "ended-old", "meta.json"),
      JSON.stringify({ id: "ended-old", pid: 999999, command: "x", cwd: "/", startedAt: week.toISOString(), startTime: "t", kind: "background", output: "", owner: "1" }),
    );
    await writeFile(join(jobsDir, "ended-old", "end"), "0");
    await mkdir(join(jobsDir, "recent"));
    await writeFile(
      join(jobsDir, "recent", "meta.json"),
      JSON.stringify({ id: "recent", pid: 999998, command: "x", cwd: "/", startedAt: new Date().toISOString(), startTime: "t", kind: "background", output: "", owner: "1" }),
    );
    for (const name of ["state-dead-1.sh", "state-dead-2.sh.tmp"]) await utimes(join(jobsDir, name), old, old);
    await utimes(join(jobsDir, "ended-old"), week, week);
    const own = createShell({ cwd: dir, jobsDir });
    await own.exec("true", {}); // it is cleaned at the first command: a session that runs nothing asks nothing
    await sleep(500);
    const left = await readdir(jobsDir);
    expect(left).toContain("state-fresh-1.sh");
    expect(left).toContain("recent");
    expect(left).not.toContain("state-dead-1.sh");
    expect(left).not.toContain("state-dead-2.sh.tmp");
    expect(left).not.toContain("ended-old");
    await own.dispose();
  });

  it("refuses an id that is not one of ours (a path, a dot)", async () => {
    for (const id of ["../x", "a/b", "..", ".", "x y", ""]) expect(await stopJob(jobsDir, id)).toBe(false);
  });
});

describe("what a review of the first version found", () => {
  const stateFiles = async () => (await readdir(jobsDir).catch(() => [] as string[])).filter((name) => name.startsWith("state-"));

  it("leaves no state file behind: not after dispose, not after a moved command has ended", async () => {
    await shell.exec("export SECRET_TOKEN=abc", {});
    expect(await stateFiles()).toHaveLength(1); // the one the next command starts from
    const moved = await shell.exec("sleep 0.6; export MORE=1", { timeoutMs: 150, onTimeout: "background" });
    await moved.background!.wait();
    await sleep(100);
    expect(await stateFiles()).toHaveLength(1); // still only that one: what the moved command saved is removed
    const running = shell.exec("export A=1; sleep 5", {});
    await sleep(400);
    await shell.dispose();
    await running;
    await sleep(100);
    expect(await stateFiles()).toEqual([]);
  });

  it("a command started with & goes on after its command has ended, is listed, and can be stopped by name", async () => {
    const pid = Number((await shell.exec("sleep 301 & echo $!", {})).output.trim());
    await shell.dispose();
    expect(alive(pid)).toBe(true);
    const listed = listJobs(jobsDir).filter((job) => job.running);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.command).toBe("sleep 301 & echo $!");
    expect(await stopJob(jobsDir, listed[0]!.id)).toBe(true);
    await sleep(300);
    expect(alive(pid)).toBe(false);
  });

  it("says when the command could not be started, and never treats a process number below 2 as a group", async () => {
    const gone = join(dir, "gone");
    await mkdir(gone);
    const inGone = createShell({ cwd: gone, jobsDir });
    await rm(gone, { recursive: true });
    const result = await inGone.exec("echo hi", {});
    expect(result.output).toContain("could not be started");
    await mkdir(join(jobsDir, "bad-1"), { recursive: true });
    for (const [id, pid] of [
      ["bad-1", -1],
      ["bad-2", 1],
      ["bad-3", 0],
    ] as const) {
      await mkdir(join(jobsDir, id), { recursive: true });
      await writeFile(
        join(jobsDir, id, "meta.json"),
        JSON.stringify({ id, pid, command: "x", cwd: "/", startedAt: new Date().toISOString(), startTime: "t", kind: "background", output: "", owner: "1" }),
      );
      expect(await stopJob(jobsDir, id)).toBe(false);
    }
    expect(listJobs(jobsDir).filter((job) => job.running)).toEqual([]);
    await inGone.dispose();
  });

  it("carries the state although the command set a trap of its own, redefined mv or printf, or changed PATH", async () => {
    await shell.exec("export A=1; mkdir t1; cd t1; trap 'echo bye' EXIT", {});
    expect((await shell.exec('echo "$A"; basename "$PWD"', {})).output).toBe("1\nt1\n");
    await shell.exec("mv() { echo hijacked; }; printf() { echo hijacked; }; grep() { :; }; export B=2; cd ..", {});
    expect((await shell.exec('echo "$B"; basename "$PWD"', {})).output).toMatch(/^2\n/);
    await shell.exec("export PATH=/nonexistent; export C=3", {});
    expect((await shell.exec('echo "$C"', {})).output).toBe("3\n");
  });

  it("works with a jobs directory given as a relative path, from another directory", async () => {
    const relative = `rel-jobs-${process.pid}`;
    try {
      const other = createShell({ cwd: dir, jobsDir: relative });
      expect((await other.exec("echo ok; export Z=9", {})).output).toBe("ok\n");
      expect((await other.exec("echo $Z", {})).output).toBe("9\n");
      await other.dispose();
    } finally {
      await rm(relative, { recursive: true, force: true });
    }
  });

  it("says so when the place that was asked for (SAKURA_JOBS_DIR) cannot be used, instead of keeping the files somewhere else", async () => {
    await writeFile(join(dir, "afile"), "x");
    process.env.SAKURA_JOBS_DIR = join(dir, "afile", "jobs"); // cannot be made: its parent is a file
    try {
      expect(() => createShell({ cwd: dir })).toThrow(/ENOTDIR|not a directory/);
    } finally {
      delete process.env.SAKURA_JOBS_DIR;
    }
  });

  it("a stop asked for twice, or after the end, does not signal a group that is not ours any more", async () => {
    const spawned = shell.spawn("true", {});
    await spawned.wait();
    spawned.kill();
    spawned.kill();
    expect(spawned.finished).toBe(true);
  });
});

describe("what the third review found", () => {
  it("stops a foreground command that writes past the size limit, and says so, instead of filling the disk for the length of the limit", async () => {
    const small = createShell({ cwd: dir, jobsDir: join(dir, "cap-jobs"), outputCapBytes: 300_000, killGraceMs: 200 });
    const started = Date.now();
    const result = await small.exec("yes", { timeoutMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.output).toContain("passed its size limit");
    await small.dispose();
  });

  it("the shell of the local environment starts when the shared name in the temporary directory is taken by a file", async () => {
    const { createLocalEnvironment } = await import("../../src/local.ts");
    const taken = join(dir, "tmp-taken");
    await mkdir(taken);
    await writeFile(join(taken, `sakura-jobs-${process.getuid?.() ?? "user"}`), "a file, not a directory");
    const before = process.env.TMPDIR;
    process.env.TMPDIR = taken;
    try {
      const env = createLocalEnvironment(dir, { confine: true });
      const result = await env.exec("echo hi", {});
      expect(result.output).toBe("hi\n");
      const moved = await env.exec("echo kept > marker.txt; sleep 5", { timeoutMs: 150, onTimeout: "background" });
      expect(new TextDecoder().decode(await env.readFile(moved.background!.outputFile))).toBeDefined(); // a confined environment reads the output file it names
      await env.dispose();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  });

  it("loads functions that need extglob to be parsed, and the ones after them", async () => {
    await shell.exec("shopt -s extglob\nfa() { case $1 in +(a|b)) echo ab;; esac; }; fb() { echo second; }", {});
    expect((await shell.exec("declare -F fa >/dev/null && echo has-fa; fb", {})).output).toBe("has-fa\nsecond\n"); // the shell option is not carried, the functions are
  });

  it("runs the EXIT trap the command set itself, and does not show its own steps under set -x", async () => {
    const marker = join(dir, "cleaned.txt");
    await shell.exec(`trap 'echo cleaned > ${marker}' EXIT; echo work`, {});
    expect(await readFile(marker, "utf8")).toBe("cleaned\n");
    const traced = await shell.exec("set -x; echo traced", {});
    expect(traced.output).not.toContain("__sakura");
    expect(traced.output).not.toContain("command -p mv");
  });

  it("says when the directory the last command left is gone, instead of starting in another one without a word", async () => {
    await shell.exec("mkdir gone && cd gone", {});
    await shell.exec("rmdir ../gone", {}); // the shell is left in a directory that no longer exists
    const next = await shell.exec("pwd", {});
    expect(next.output).toContain("is gone");
  });

  it("keeps the process start time the same under another time zone or language, so a task is still found", async () => {
    const spawned = shell.spawn("sleep 30", {});
    const recorded = listJobs(jobsDir).find((job) => job.pid === spawned.pid)!.startTime;
    const before = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
    process.env.TZ = "Asia/Tokyo";
    process.env.LC_ALL = "de_DE.UTF-8";
    try {
      expect(listJobs(jobsDir).find((job) => job.pid === spawned.pid)!.running).toBe(true);
      expect(await createLocalMachineForTest().startTime(spawned.pid)).toBe(recorded);
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    spawned.kill();
  });

  it("keeps an environment variable whose name is not a shell identifier", async () => {
    process.env["SHELL.TEST-ODD"] = "odd";
    try {
      const own = createShell({ cwd: dir, jobsDir: join(dir, "odd-jobs") });
      await own.exec("export FIRST=1", {});
      expect((await own.exec("env | grep -c '^SHELL.TEST-ODD=odd$'", {})).output).toBe("1\n");
      await own.dispose();
    } finally {
      delete process.env["SHELL.TEST-ODD"];
    }
  });
});

function createLocalMachineForTest() {
  return createLocalMachine();
}

describe("what the test review found missing", () => {
  it("a task that ignores TERM is killed after the grace, and stopJob says it stopped it", async () => {
    const spawned = shell.spawn("trap '' TERM; while :; do sleep 1; done", {});
    await sleep(500);
    const [job] = listJobs(jobsDir).filter((entry) => entry.running);
    expect(await stopJob(jobsDir, job!.id, { killGraceMs: 200 })).toBe(true);
    await sleep(600);
    expect(alive(spawned.pid)).toBe(false);
  });

  it("stopping a task that has ended is refused, and nothing is signalled", async () => {
    const spawned = shell.spawn("true", {});
    await spawned.wait();
    const [job] = listJobs(jobsDir);
    expect(job!.running).toBe(false);
    expect(await stopJob(jobsDir, job!.id)).toBe(false);
  });

  it("a record whose process number belongs to another process (another start time) is neither running nor stoppable", async () => {
    await mkdir(join(jobsDir, "reused-1"), { recursive: true });
    await writeFile(
      join(jobsDir, "reused-1", "meta.json"),
      JSON.stringify({
        id: "reused-1",
        pid: process.pid,
        command: "x",
        cwd: "/",
        startedAt: new Date().toISOString(),
        startTime: "a start time that is not this process's",
        kind: "background",
        output: "",
        owner: "1",
      }),
    );
    expect(listJobs(jobsDir).find((job) => job.id === "reused-1")!.running).toBe(false);
    expect(await stopJob(jobsDir, "reused-1")).toBe(false);
  });

  it("process numbers 0, 1 and below are never signalled, even with the real start time of init", async () => {
    const kill = vi.spyOn(process, "kill");
    try {
      const machine = createLocalMachineForTest();
      for (const pid of [1, 0, -1]) await machine.signalGroup(pid, "KILL");
      expect(kill.mock.calls.filter(([target]) => (target as number) <= 1 && (target as number) !== -1 * Number.MAX_SAFE_INTEGER)).toEqual([]);
      const initStart = await machine.startTime(1);
      await mkdir(join(jobsDir, "init-1"), { recursive: true });
      await writeFile(
        join(jobsDir, "init-1", "meta.json"),
        JSON.stringify({ id: "init-1", pid: 1, command: "x", cwd: "/", startedAt: new Date().toISOString(), startTime: initStart ?? "t", kind: "background", output: "", owner: "1" }),
      );
      expect(await stopJob(jobsDir, "init-1")).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it("lists the finished tasks with their exit codes, in the order they were started, and never a command in the foreground", async () => {
    const first = shell.spawn("exit 7", {});
    await sleep(15);
    const second = shell.spawn("exit 0", {});
    await Promise.all([first.wait(), second.wait()]);
    const listed = listJobs(jobsDir);
    expect(listed.map((job) => job.exitCode)).toEqual([7, 0]);
    expect(listed.map((job) => job.pid)).toEqual([first.pid, second.pid]);
    const running = shell.exec("sleep 2", {});
    await sleep(300);
    expect(listJobs(jobsDir).filter((job) => job.running)).toEqual([]); // a command the session waits for is not a task
    await running;
  });

  it("never removes the record of a task that still runs, however old the directory is", async () => {
    const spawned = shell.spawn("sleep 30", {});
    const [job] = listJobs(jobsDir);
    const old = new Date(Date.now() - 20 * 24 * 3600 * 1000);
    await utimes(join(jobsDir, job!.id), old, old);
    const other = createShell({ cwd: dir, jobsDir });
    await other.exec("true", {});
    await sleep(500);
    expect((await readdir(jobsDir)).includes(job!.id)).toBe(true);
    expect(alive(spawned.pid)).toBe(true);
    await other.dispose();
  });

  it("the default directory of the tasks follows SAKURA_JOBS_DIR", () => {
    process.env.SAKURA_JOBS_DIR = "/somewhere/else";
    try {
      expect(defaultJobsDir()).toBe("/somewhere/else");
    } finally {
      delete process.env.SAKURA_JOBS_DIR;
    }
    expect(defaultJobsDir()).toMatch(/sakura-jobs-/);
  });

  it("spawn starts in the directory it is given, and a signal that is already aborted stops it at once", async () => {
    await mkdir(join(dir, "sub"));
    await shell.spawn("pwd > here.txt", { cwd: join(dir, "sub") }).wait();
    expect((await readFile(join(dir, "sub", "here.txt"), "utf8")).trim()).toBe(await realDir(join(dir, "sub")));
    const controller = new AbortController();
    controller.abort();
    const stopped = shell.spawn("sleep 30", { signal: controller.signal });
    await Promise.race([stopped.wait(), sleep(5000)]);
    expect(alive(stopped.pid)).toBe(false);
  });

  it("a session with no persistent shell starts every command from nothing", async () => {
    const { createLocalEnvironment } = await import("../../src/local.ts");
    const env = createLocalEnvironment(dir, { persistentShell: false, jobsDir: join(dir, "np-jobs") });
    await env.exec("cd / && export GONE=1", {});
    expect((await env.exec('pwd; echo "[$GONE]"', {})).output).toBe(`${await realDir(dir)}\n[]\n`);
    await env.dispose();
  });

  it("two sessions on one directory each carry their own state, and one pruning does not touch the other's", async () => {
    const left = createShell({ cwd: dir, jobsDir });
    const right = createShell({ cwd: dir, jobsDir });
    await left.exec("export WHO=left", {});
    await right.exec("export WHO=right", {});
    await left.exec("true", {});
    expect((await left.exec("echo $WHO", {})).output).toBe("left\n");
    expect((await right.exec("echo $WHO", {})).output).toBe("right\n");
    await left.dispose();
    expect((await right.exec("echo $WHO", {})).output).toBe("right\n");
    await right.dispose();
  });
});

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}
async function realDir(path: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(path);
}
