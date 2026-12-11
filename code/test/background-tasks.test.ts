// Commands that run apart from the session, as the person sees them: the list, stopping, and what is said when leaving. Real processes through the local environment.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { forgetTasks, leavingNote, runningTasks, tasksCommand, tasksDirectory, tasksReport } from "../src/background-tasks.ts";
import { createLocalEnvironment, defaultJobsDir, stopJob } from "../src/framework.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const NOT_ENGLISH = /[^ -~\n]/; // anything but printable ASCII and a newline

describe("background tasks", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "tasks-test-"));
    forgetTasks();
  });
  afterEach(async () => {
    await tasksCommand("stop all", directory);
    await sleep(300);
    forgetTasks();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("says there are none, in English", async () => {
    assert.equal(await tasksCommand("", directory), "No background tasks are running.");
    assert.equal(leavingNote([]), "");
  });

  it("lists a command that was started in the background, and one that was moved there, with what is needed to find them", async () => {
    const env = createLocalEnvironment(directory, { jobsDir: join(directory, "jobs") });
    env.spawn("sleep 30", {});
    const moved = await env.exec("sleep 31", { timeoutMs: 150, onTimeout: "background" });
    assert.ok(moved.background);
    forgetTasks();
    const jobs = runningTasks(join(directory, "jobs"));
    assert.equal(jobs.length, 2);
    const report = tasksReport(jobs);
    assert.match(report, /1\. `sleep 30` running for \d+s \(pid \d+\)\n {3}output: \S+/);
    assert.match(report, /2\. `sleep 31`/);
    assert.match(report, /\/tasks stop N/);
    assert.doesNotMatch(report, NOT_ENGLISH);
    assert.match(leavingNote(jobs), /^2 background tasks are still running \(pid \d+, \d+\)\. They keep running after you leave; stop one with kill -- -PID\.$/);
    await env.dispose(); // the commands in the background are left running
    forgetTasks();
    assert.equal(runningTasks(join(directory, "jobs")).length, 2);
  });

  it("stops one task by its number, or all, and says what it did", async () => {
    const jobs = join(directory, "jobs");
    const env = createLocalEnvironment(directory, { jobsDir: jobs });
    env.spawn("sleep 30", {});
    env.spawn("sleep 31", {});
    forgetTasks();
    assert.equal(runningTasks(jobs).length, 2);
    assert.match(await tasksCommand("stop 9", jobs), /^There is no task 9 in the list you were shown\./);
    assert.equal(await tasksCommand("stop", jobs), "Say which task to stop: `/tasks stop N` or `/tasks stop all`.");
    assert.equal(await tasksCommand("stop 1", jobs), "Stopped 1 background task.");
    await sleep(500);
    forgetTasks();
    assert.equal(runningTasks(jobs).length, 1);
    assert.equal(await tasksCommand("stop all", jobs), "Stopped 1 background task.");
    await sleep(500);
    forgetTasks();
    assert.equal(runningTasks(jobs).length, 0);
  });

  it("`/tasks stop N` means the task that was number N when it was shown, also when an earlier one has ended since", async () => {
    const jobs = join(directory, "jobs");
    const env = createLocalEnvironment(directory, { jobsDir: jobs });
    env.spawn("sleep 30", {});
    env.spawn("sleep 31", {});
    env.spawn("sleep 32", {});
    forgetTasks();
    assert.match(await tasksCommand("", jobs), /3\. `sleep 32`/);
    // the first ends by itself (here: is stopped from outside) before the person types the number
    const [first] = runningTasks(jobs);
    await stopJob(jobs, first!.id);
    await sleep(400);
    assert.equal(await tasksCommand("stop 2", jobs), "Stopped 1 background task.");
    await sleep(500);
    forgetTasks();
    assert.deepEqual(
      runningTasks(jobs)
        .map((job) => job.command)
        .sort(),
      ["sleep 32"],
    );
    assert.match(await tasksCommand("stop 9", jobs), /^There is no task 9 in the list you were shown\./);
  });

  it("the tasks of a conversation are in the directory of that conversation, and its directory is named by its session id", () => {
    assert.equal(tasksDirectory("0b1c"), join(defaultJobsDir(), "0b1c"));
  });

  it("`/tasks all` lists what runs in every conversation (and in the root, where older versions put them), and a stop by number reaches the right directory", async () => {
    const root = join(directory, "root");
    const a = join(root, "conversation-aaaaaaaa");
    const b = join(root, "conversation-bbbbbbbb");
    createLocalEnvironment(directory, { jobsDir: a }).spawn("sleep 30", {});
    createLocalEnvironment(directory, { jobsDir: b }).spawn("sleep 31", {});
    createLocalEnvironment(directory, { jobsDir: root }).spawn("sleep 32", {}); // a task of an older version: directly in the root
    forgetTasks();
    assert.equal(runningTasks(a).length, 1, "a conversation reads only its own directory");
    const all = await tasksCommand("all", a, false, root);
    assert.match(all, /`sleep 30`/);
    assert.match(all, /`sleep 31`.*conversation-/s);
    assert.match(all, /`sleep 32`/);
    assert.equal(await tasksCommand("stop 2", a, false, root), "Stopped 1 background task.");
    await sleep(500);
    forgetTasks();
    assert.equal(runningTasks(b).length + runningTasks(a).length + runningTasks(root).length, 2, "one of the three was stopped, in its own directory");
    await tasksCommand("stop all", root);
    await tasksCommand("stop all", b);
  });

  it("asks nothing of the other conversations unless `all` is asked", async () => {
    const root = join(directory, "root");
    createLocalEnvironment(directory, { jobsDir: join(root, "other") }).spawn("sleep 30", {});
    forgetTasks();
    assert.equal(await tasksCommand("", join(root, "mine"), false, root), "No background tasks are running.");
    assert.equal(leavingNote(runningTasks(join(root, "mine"))), "");
    await tasksCommand("stop all", join(root, "other"));
  });

  it("copes with a directory that is not there, and with a record that is not what it should be", async () => {
    const jobs = join(directory, "nothing-here");
    assert.deepEqual(runningTasks(jobs), []);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(jobs, "a"), { recursive: true });
    await mkdir(join(jobs, "b"), { recursive: true });
    await writeFile(join(jobs, "a", "meta.json"), "null");
    await writeFile(join(jobs, "b", "meta.json"), "{}");
    forgetTasks();
    assert.deepEqual(runningTasks(jobs), []);
  });

  it("says that the tasks of a session on another machine are on that machine, and does not list the ones of this machine as if they were", async () => {
    const jobs = join(directory, "jobs");
    createLocalEnvironment(directory, { jobsDir: jobs }).spawn("sleep 30", {});
    forgetTasks();
    const text = await tasksCommand("", jobs, true);
    assert.match(text, /on the other machine/);
    assert.doesNotMatch(text, /sleep 30/);
    assert.doesNotMatch(text, /[^ -~\n]/); // English only
  });

  it("`stop all` with nothing running says so; `stop N` before any list was shown uses the list as it is now", async () => {
    const jobs = join(directory, "jobs");
    assert.equal(await tasksCommand("stop all", jobs), "No background tasks are running.");
    tasksReport([]); // nothing was shown yet
    createLocalEnvironment(directory, { jobsDir: jobs }).spawn("sleep 30", {});
    forgetTasks();
    assert.equal(await tasksCommand("stop 1", jobs), "Stopped 1 background task.");
  });

  it("does not stop a process that is not the one that was recorded (the number was given out again), and says how many it stopped", async () => {
    const jobs = join(directory, "jobs");
    const spawned = createLocalEnvironment(directory, { jobsDir: jobs }).spawn("sleep 30", {});
    forgetTasks();
    const [job] = runningTasks(jobs);
    tasksReport([job!]);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(jobs, job!.id, "meta.json"), JSON.stringify({ ...job, startTime: "another start time" }));
    forgetTasks();
    const text = await tasksCommand("stop 1", jobs);
    assert.match(text, /^Stopped 0 of 1; the others had already ended or their process was not the one recorded\./);
    process.kill(spawned.pid, 0); // still alive
  });

  it("the age shows seconds up to 89, minutes from 90 seconds, hours from 90 minutes (the edges)", () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    const shown = (seconds: number) =>
      /running for (\S+) /.exec(
        tasksReport(
          [{ id: "x", pid: 1, command: "c", cwd: "/", startedAt: new Date(now - seconds * 1000).toISOString(), kind: "background", output: "/o", owner: "1", running: true, directory: "/d" } as never],
          now,
        ),
      )?.[1];
    assert.equal(shown(89), "89s");
    assert.equal(shown(90), "2m"); // 1.5 minutes, rounded
    assert.equal(shown(5399), "90m");
    assert.equal(shown(5400), "2h"); // 1.5 hours, rounded
  });

  it("the command is cut at 60 characters in the list", () => {
    const row = tasksReport([
      { id: "x", pid: 1, command: "z".repeat(70), cwd: "/", startedAt: new Date().toISOString(), kind: "background", output: "/o", owner: "1", running: true, directory: "/d" } as never,
    ]);
    assert.ok(row.includes(`\`${"z".repeat(60)}\``));
    assert.ok(!row.includes("z".repeat(61)));
  });

  it("a reading is used again for two seconds and not longer", async () => {
    const jobs = join(directory, "cache-jobs");
    const env = createLocalEnvironment(directory, { jobsDir: jobs });
    env.spawn("sleep 30", {});
    forgetTasks();
    assert.equal(runningTasks(jobs, 10_000).length, 1);
    env.spawn("sleep 31", {});
    assert.equal(runningTasks(jobs, 12_000).length, 1, "exactly two seconds later: still the earlier reading");
    assert.equal(runningTasks(jobs, 12_001).length, 2, "a millisecond more: read again");
    await tasksCommand("stop all", jobs);
  });

  it("`/tasks all` says in which conversation each task runs (in the line of the task, not only in its output path)", async () => {
    const root = join(directory, "labels");
    createLocalEnvironment(directory, { jobsDir: join(root, "abcdefghijklmnop") }).spawn("sleep 30", {});
    forgetTasks();
    assert.match(await tasksCommand("all", join(root, "abcdefghijklmnop"), false, root), /\(pid \d+, conversation abcdefgh\)/);
    assert.doesNotMatch(await tasksCommand("", join(root, "abcdefghijklmnop"), false, root), /conversation abcdefgh/);
    await tasksCommand("stop all", join(root, "abcdefghijklmnop"));
  });

  it("keeps the list of a directory apart from the list of another, and a stop makes the next reading fresh", async () => {
    const one = join(directory, "one");
    const two = join(directory, "two");
    createLocalEnvironment(directory, { jobsDir: one }).spawn("sleep 30", {});
    forgetTasks();
    assert.equal(runningTasks(one, 0).length, 1);
    assert.equal(runningTasks(two, 100).length, 0); // another directory: not the cached list of the first
    assert.equal(runningTasks(one, 200).length, 1);
    await tasksCommand("stop all", one);
    await sleep(500);
    assert.equal(runningTasks(one, 1_000_000).length, 0);
  });

  it("shows the age of a task in seconds, minutes and hours, and cuts and flattens its command", () => {
    const job = (startedAt: string, command: string) => ({
      id: "x",
      pid: 5,
      command,
      cwd: "/",
      startedAt,
      startTime: "t",
      kind: "background" as const,
      output: "/o",
      owner: String(process.pid),
      running: true,
      directory: "/jobs/conversation",
    });
    const now = Date.parse("2026-12-11T12:00:00Z");
    const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
    assert.match(tasksReport([job(ago(89), "a")], now), /running for 89s/);
    assert.match(tasksReport([job(ago(91), "a")], now), /running for 2m/);
    assert.match(tasksReport([job(ago(5399), "a")], now), /running for 90m/);
    assert.match(tasksReport([job(ago(5401), "a")], now), /running for 2h/);
    const long = tasksReport([job(ago(5), `echo ${"x".repeat(100)}\n  second line`)], now);
    assert.match(long, /`echo x{55}`/); // 60 characters of the command, whitespace flattened
    assert.doesNotMatch(long, /second/);
  });

  it("every text of the tasks, the leave note and the reports is English (printable ASCII)", async () => {
    const jobs = join(directory, "jobs");
    const env = createLocalEnvironment(directory, { jobsDir: jobs });
    env.spawn("sleep 30", {});
    forgetTasks();
    const texts = [
      leavingNote(runningTasks(jobs)),
      leavingNote([...runningTasks(jobs), ...runningTasks(jobs)]),
      tasksReport(runningTasks(jobs)),
      tasksReport([]),
      await tasksCommand("", jobs),
      await tasksCommand("stop", jobs),
      await tasksCommand("stop 9", jobs),
      await tasksCommand("", jobs, true),
      await tasksCommand("stop all", jobs),
    ];
    for (const text of texts) assert.doesNotMatch(text, NOT_ENGLISH, text);
  });
});
