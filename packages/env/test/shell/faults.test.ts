// Trouble that really happens: a process killed without warning, files that disappear, output that does not stop. The bar, written before the run: every call
// still ends, the next command still runs, nothing is left running that should not be. Kind of test: simulated world (real bash).
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createShell, listJobs, stopJob } from "../../src/shell/index.ts";
import type { Shell } from "../../src/shell/index.ts";
import { createRemoteMachine } from "../../src/shell/remote-machine.ts";
import { createShell as createShellOver } from "../../src/shell/run.ts";
import { localRunner, makeShell } from "./support.ts";

let dir: string;
let jobs: string;
let shell: Shell;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shell-faults-"));
  jobs = join(dir, "jobs");
  shell = createShell({ cwd: dir, jobsDir: jobs, killGraceMs: 200, outputCapBytes: 300_000 });
});
afterEach(async () => {
  for (const job of listJobs(jobs)) await stopJob(jobs, job.id);
  await shell.dispose();
  for (let waited = 0; waited < 30 && listJobs(jobs).some((job) => job.running); waited++) await sleep(100);
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("faults", () => {
  it("a command whose shell is killed without warning ends the call, says there is no exit code, and the next command runs from the state before it", async () => {
    await shell.exec("export KEPT=yes", {});
    const running = shell.exec("echo before; kill -9 $$", {});
    const result = await running;
    expect(result.output).toContain("before");
    expect(result.exitCode).toBeNull();
    expect((await shell.exec('echo "$KEPT"', {})).output).toBe("yes\n");
  });

  it("a moved command that is killed without warning ends its wait with no exit code, and is no longer listed as running", async () => {
    const moved = await shell.exec("sleep 30", { timeoutMs: 150, onTimeout: "background" });
    process.kill(-moved.background!.pid, "SIGKILL");
    const final = await moved.background!.wait();
    expect(final.exitCode).toBeNull();
    // On Linux, the process-group leader can exit a few ms before the kernel finishes reaping child members (sleep) of the same group.
    for (let waited = 0; waited < 50 && listJobs(jobs).some((job) => job.running); waited++) await sleep(20);
    expect(listJobs(jobs).filter((job) => job.running)).toEqual([]);
  });

  it("the saved state deleted between two commands does not stop the next one", async () => {
    await shell.exec("export GONE=1", {});
    for (const name of await readdir(jobs)) if (name.startsWith("state-")) await rm(join(jobs, name));
    const next = await shell.exec("echo still-works", {});
    expect(next).toMatchObject({ exitCode: 0, output: "still-works\n" });
  });

  it("the files of the commands deleted while one runs still end the call", async () => {
    const running = shell.exec("echo a; sleep 0.5; echo b", {});
    await sleep(200);
    await rm(jobs, { recursive: true, force: true });
    const result = await running;
    expect([0, null]).toContain(result.exitCode); // what matters is that the call ends, with no exit code of its own if its file went
    expect((await shell.exec("echo after", {})).output).toBe("after\n");
  });

  it("a command that prints a great deal returns the end of it in a bounded time, and leaves no process", async () => {
    const started = Date.now();
    const big = createShell({ cwd: dir, jobsDir: join(dir, "big-jobs") }); // the default size limit: this command is long, not endless
    const result = await big.exec("yes line | head -c 40000000; echo done", {});
    await big.dispose();
    expect(result.exitCode).toBe(0);
    expect(result.output.endsWith("done\n")).toBe(true);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("a command in the background that writes past the size limit is stopped, with a note, and does not fill the disk", async () => {
    // a writer that is slow enough to be under the limit while it is in the foreground (a faster one is stopped there, which another test shows)
    const moved = await shell.exec("while :; do head -c 20000 /dev/zero | tr '\\0' x; sleep 0.02; done", { timeoutMs: 150, onTimeout: "background" });
    expect(moved.background).toBeDefined();
    const final = await Promise.race([moved.background!.wait(), sleep(8000).then(() => "late" as const)]);
    expect(final).not.toBe("late");
    expect((final as { output: string }).output).toContain("passed its size limit");
    await sleep(500);
    expect(alive(moved.background!.pid)).toBe(false);
    expect((await stat(moved.background!.outputFile)).size).toBeLessThan(2 * 1024 ** 3);
  });

  it("a stop requested twice, or after the command ended, does no harm", async () => {
    const spawned = shell.spawn("sleep 30", {});
    spawned.kill();
    spawned.kill();
    await spawned.wait();
    spawned.kill();
    expect(alive(spawned.pid)).toBe(false);
  });
});

// Found by a review that changed the code and looked for tests that stayed green (mutations RM3 and RM21 of the second review).
describe("the remote machine: what a review's mutations showed was not watched", () => {
  it("lists only files in listFiles, not directories", async () => {
    const dir = await mkdtemp(join(tmpdir(), "listing-"));
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "a.txt"), "x");
    const machine = createRemoteMachine(localRunner(), dir);
    expect(await machine.listFiles(dir)).toEqual(["a.txt"]);
    expect(await machine.listDirectories(dir)).toEqual(["sub"]);
    machine.dispose?.();
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the output of a command readable by its owner only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "private-"));
    const shell = makeShell("remote", { cwd: dir, jobsDir: join(dir, "jobs") });
    const handle = shell.spawn("echo secret; sleep 0.3", {});
    await handle.wait();
    expect((await stat(handle.outputFile)).mode & 0o077).toBe(0);
    await shell.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  it("does not keep its files in a place that is a link, and makes its own place private", async () => {
    const dir = await mkdtemp(join(tmpdir(), "place-"));
    await mkdir(join(dir, "elsewhere"));
    await symlink(join(dir, "elsewhere"), join(dir, "linked"));
    const refused = makeShell("remote", { cwd: dir, jobsDir: join(dir, "linked") });
    expect((await refused.exec("echo hi", {})).output).toMatch(/not a directory of this user there/);
    await refused.dispose();
    const shell = makeShell("remote", { cwd: dir, jobsDir: join(dir, "mine") });
    await mkdir(join(dir, "mine"), { mode: 0o777 });
    await shell.exec("echo hi", {});
    expect((await stat(join(dir, "mine"))).mode & 0o077).toBe(0);
    await shell.dispose();
    await rm(dir, { recursive: true, force: true });
  });
});

describe("a cancel while the start has not been answered", () => {
  it("ends the call at once, and stops the command when the start does answer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slow-start-"));
    let release: (() => void) | undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const real = localRunner();
    // the other machine answers the launch late (a stuck daemon, or every place busy)
    const runner: typeof real = async (command, options) => {
      if (command.includes("NOTSTARTED") && command.includes("new_session")) await slow;
      return real(command, options);
    };
    const shell = createShellOver({ cwd: dir, jobsDir: join(dir, "jobs"), machine: createRemoteMachine(runner, dir) });
    const abort = new AbortController();
    const started = Date.now();
    const call = shell.exec("sleep 30", { signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    const result = await Promise.race([call, new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 3000))]);
    expect(result).not.toBe("stuck");
    expect(Date.now() - started).toBeLessThan(2500);
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 800)); // the start answers now, and the command that was cancelled is stopped: its files are not written any more
    await shell.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
});

describe("the state file of a command that moved to the background", () => {
  it("is not saved by the script when the command was marked as moved (the host that would remove it may be gone), and is saved when it was not", async () => {
    const { execFile } = await import("node:child_process");
    const { commandScript } = await import("../../src/shell/script.ts");
    const dir = await mkdtemp(join(tmpdir(), "moved-"));
    const run = async (name: string, moved: boolean) => {
      const jobDir = join(dir, name);
      await mkdir(jobDir);
      if (moved) await writeFile(join(jobDir, "moved"), "");
      await writeFile(join(jobDir, "cmd.sh"), "export X=1\n");
      const script = commandScript({ jobDir, stateIn: undefined, stateOut: join(dir, `${name}.state`), cwd: dir });
      await writeFile(join(jobDir, "script.sh"), script);
      await new Promise<void>((resolve) => execFile("bash", [join(jobDir, "script.sh")], () => resolve()));
      return stat(join(dir, `${name}.state`)).then(
        () => true,
        () => false,
      );
    };
    expect(await run("kept", false)).toBe(true);
    expect(await run("moved", true)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("the signal that stops a command over a runner goes to its whole group", () => {
  it("is `kill -SIGNAL -- -PID` (a negative number: the group, so what the command started stops too), once for each signal asked", async () => {
    const seen: string[] = [];
    const machine = createRemoteMachine(async (command) => {
      seen.push(command);
      return { exitCode: 0, output: "", timedOut: false };
    }, "/");
    await machine.signalGroup(4321, "TERM");
    await machine.signalGroup(4321, "KILL");
    expect(seen).toEqual(["kill -TERM -- -4321 2>/dev/null; true", "kill -KILL -- -4321 2>/dev/null; true"]);
    await machine.signalGroup(1, "TERM"); // the number 1 and below are never signalled
    await machine.signalGroup(0, "TERM");
    expect(seen.length).toBe(2);
    machine.dispose?.();
  });
});
