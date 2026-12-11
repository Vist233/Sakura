// The place of the jobs is the same for the shell, /tasks, the status line and the question on leaving: when the shared name in /tmp cannot be used (somebody else made it),
// everyone takes the same other place, so the tasks of a session are never invisible to the one that started them.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createShell, defaultJobsDir, listJobs, stopJob } from "../../src/shell/index.ts";

let root: string;
const saved = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, SAKURA_JOBS_DIR: process.env.SAKURA_JOBS_DIR };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "jobs-dir-"));
  await mkdir(join(root, "tmp"));
  await mkdir(join(root, "home"));
  process.env.TMPDIR = join(root, "tmp");
  process.env.HOME = join(root, "home");
  delete process.env.SAKURA_JOBS_DIR;
});
afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

describe("the default place of the jobs", () => {
  it("is the shared name in the temporary directory when it can be used", async () => {
    expect(defaultJobsDir()).toBe(join(root, "tmp", `sakura-jobs-${process.getuid?.() ?? "user"}`));
  });

  it("takes the home directory from HOME when it is set (a program that was told another home, and the tests that set one, must not reach the real one)", async () => {
    await writeFile(join(root, "tmp", `sakura-jobs-${process.getuid?.() ?? "user"}`), "taken");
    expect(defaultJobsDir()).toBe(join(root, "home", ".sakura", "jobs"));
  });

  it("is a place in the home directory when the shared name is taken by something that is not a directory of this user, and the shell, listJobs and a later session agree", async () => {
    await writeFile(join(root, "tmp", `sakura-jobs-${process.getuid?.() ?? "user"}`), "taken");
    const place = defaultJobsDir();
    expect(place.startsWith(join(root, "home"))).toBe(true);
    const shell = createShell({ cwd: root });
    expect(shell.jobsDirectory).toBe(place);
    shell.spawn("sleep 5", {});
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(listJobs(defaultJobsDir()).map((job) => job.command)).toEqual(["sleep 5"]);
    await shell.dispose();
    await stopJob(defaultJobsDir(), listJobs(defaultJobsDir())[0]!.id);
  });
});

describe("the one rule of deletion: more than 200 of them and older than 7 days", () => {
  const DAY = 86_400_000;
  /** `count` task directories named job0000.., job0000 the oldest; the first `old` of them are 8 days old, the others 2 days old at the youngest end. */
  async function records(directory: string, count: number, old: number): Promise<void> {
    const { utimes } = await import("node:fs/promises");
    await mkdir(directory, { recursive: true });
    for (let i = 0; i < count; i++) {
      const id = `job${String(i).padStart(4, "0")}`;
      await mkdir(join(directory, id));
      await writeFile(
        join(directory, id, "meta.json"),
        JSON.stringify({ id, pid: 2_000_000 + i, command: "echo", cwd: "/", startedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(), kind: "background", output: join(directory, id, "out") }),
      );
      await writeFile(join(directory, id, "end"), "0");
      const when = new Date(Date.now() - (i < old ? 8 * DAY + (old - i) * 60_000 : 2 * DAY - (count - i) * 1000));
      await utimes(join(directory, id), when, when);
    }
  }
  const prune = async (directory: string) => {
    const { pruneJobs } = await import("../../src/shell/jobs.ts");
    const { createLocalMachine } = await import("../../src/shell/local-target.ts");
    await pruneJobs(createLocalMachine(), directory);
    const { readdir } = await import("node:fs/promises");
    return (await readdir(directory)).sort();
  };

  it("deletes what is beyond the newest 200 and older than 7 days", async () => {
    const dir = join(root, "a");
    await records(dir, 260, 100); // the 60 beyond the newest 200 are all old
    const left = await prune(dir);
    expect(left.length).toBe(200);
    expect(left[0]).toBe("job0060");
  });

  it("keeps all of them when they are young, however many (more than 200 but not older than 7 days)", async () => {
    const dir = join(root, "b");
    await records(dir, 260, 0);
    expect((await prune(dir)).length).toBe(260);
  });

  it("keeps all of them when there are not more than 200, however old", async () => {
    const dir = join(root, "c");
    await records(dir, 150, 150);
    expect((await prune(dir)).length).toBe(150);
  });

  it("needs both: of the 60 beyond the newest 200 only the 30 that are old go", async () => {
    const dir = join(root, "d");
    await records(dir, 260, 30);
    expect((await prune(dir)).length).toBe(230);
  });

  it("a task that is still running is never deleted, however old and however many there are", async () => {
    const dir = join(root, "g");
    await records(dir, 260, 260);
    // the oldest record is a process that is alive (this one), with no start time recorded
    const oldest = join(dir, "job0000", "meta.json");
    const { readFile } = await import("node:fs/promises");
    await writeFile(oldest, JSON.stringify({ ...JSON.parse(await readFile(oldest, "utf8")), pid: process.pid }));
    await rm(join(dir, "job0000", "end"));
    const { utimes } = await import("node:fs/promises");
    const longAgo = new Date(Date.now() - 30 * DAY);
    await utimes(join(dir, "job0000"), longAgo, longAgo); // taking the end file away changed the time of the directory: it is the oldest again
    const left = await prune(dir);
    expect(left).toContain("job0000");
    expect(left.filter((name) => name !== "job0000").length, left.slice(0, 3).join()).toBe(200);
    expect(left.length).toBe(201); // the 200 newest and the running one
  });

  it("the same for the state files, and nothing else is touched", async () => {
    const { utimes, readdir } = await import("node:fs/promises");
    const dir = join(root, "e");
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 250; i++) {
      const file = join(dir, `state-s${String(i).padStart(3, "0")}-1.sh`);
      await writeFile(file, "export A=1\n");
      const when = new Date(Date.now() - (i < 100 ? 9 * DAY : 1 * DAY));
      await utimes(file, when, when);
    }
    await writeFile(join(dir, "notes.txt"), "x");
    await prune(dir);
    const left = await readdir(dir);
    expect(left.filter((name) => name.startsWith("state-")).length).toBe(200);
    expect(left).toContain("notes.txt");
  });

  it("an old directory with nothing recorded and old state files are not deleted by an age rule of their own", async () => {
    const { utimes } = await import("node:fs/promises");
    const dir = join(root, "f");
    await mkdir(join(dir, "half"), { recursive: true });
    await writeFile(join(dir, "state-s1-1.sh"), "x");
    const old = new Date(Date.now() - 30 * DAY);
    await utimes(join(dir, "half"), old, old);
    await utimes(join(dir, "state-s1-1.sh"), old, old);
    expect((await prune(dir)).sort()).toEqual(["half", "state-s1-1.sh"]);
  });
});
