// Commands that run apart from the session, as the person sees them: the list, stopping, and what is said when leaving. Real processes through the local environment.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { forgetTasks, leavingNote, ownTasks, runningTasks, tasksCommand, tasksReport } from "../src/background-tasks.ts";
import { createLocalEnvironment, stopJob } from "../src/framework.ts";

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

  it("names the tasks of this session as the ones that are left when it ends, and says so for those of an earlier session", async () => {
    const jobs = join(directory, "jobs");
    const env = createLocalEnvironment(directory, { jobsDir: jobs });
    env.spawn("sleep 30", {});
    env.spawn("sleep 31", {});
    forgetTasks();
    const both = runningTasks(jobs);
    const [, second] = both;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(jobs, second!.id, "meta.json"), JSON.stringify({ ...second, owner: "999999" }));
    forgetTasks();
    const now = runningTasks(jobs);
    assert.equal(ownTasks(now).length, 1);
    assert.equal(ownTasks(now)[0]!.command, "sleep 30");
    assert.match(tasksReport(now), /sleep 31`.*\(pid \d+, from an earlier session\)/);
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
});
