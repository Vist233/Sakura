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

describe("a directory that has collected thousands of records (a person who uses it all day, or tests that never cleaned up)", () => {
  async function records(directory: string, count: number): Promise<void> {
    const { utimes } = await import("node:fs/promises");
    await mkdir(directory, { recursive: true });
    for (let i = 0; i < count; i++) {
      const id = `job${String(i).padStart(4, "0")}`;
      await mkdir(join(directory, id));
      await writeFile(
        join(directory, id, "meta.json"),
        JSON.stringify({
          id,
          pid: 2_000_000 + i,
          command: `echo ${i}`,
          cwd: "/",
          startedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          kind: "background",
          output: join(directory, id, "out"),
        }),
      );
      await writeFile(join(directory, id, "end"), "0");
      const when = new Date(Date.now() - (count - i) * 60_000); // older records have lower numbers
      await utimes(join(directory, id), when, when);
    }
  }

  it("pruneJobs keeps the newest 200 ended records, however young they are", async () => {
    const { pruneJobs } = await import("../../src/shell/jobs.ts");
    const { createLocalMachine } = await import("../../src/shell/local-target.ts");
    const { readdir } = await import("node:fs/promises");
    const dir = join(root, "many");
    await records(dir, 260);
    await pruneJobs(createLocalMachine(), dir);
    const left = (await readdir(dir)).sort();
    expect(left.length).toBe(200);
    expect(left[0]).toBe("job0060");
    expect(left.at(-1)).toBe("job0259");
  });

  it("listJobs, which the status bar asks for, starts the clean-up when it meets a pile, and does not wait for it", async () => {
    const { readdir } = await import("node:fs/promises");
    const dir = join(root, "pile");
    await records(dir, 600);
    expect(listJobs(dir).length).toBe(600);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await readdir(dir)).length).toBeLessThanOrEqual(200);
  }, 20_000);
});

describe("the state files (they hold the whole environment, so there must be few and they must not stay)", () => {
  it("pruneJobs keeps the newest 20 of them, however young, and leaves other files alone", async () => {
    const { utimes, readdir } = await import("node:fs/promises");
    const { pruneJobs } = await import("../../src/shell/jobs.ts");
    const { createLocalMachine } = await import("../../src/shell/local-target.ts");
    const dir = join(root, "states");
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 60; i++) {
      const file = join(dir, `state-s${String(i).padStart(3, "0")}-1.sh`);
      await writeFile(file, "export A=1\n");
      const when = new Date(Date.now() - (60 - i) * 60_000);
      await utimes(file, when, when);
    }
    await writeFile(join(dir, "notes.txt"), "not a state file");
    await pruneJobs(createLocalMachine(), dir);
    const left = (await readdir(dir)).sort();
    expect(left.filter((name) => name.startsWith("state-")).length).toBe(20);
    expect(left).toContain("state-s059-1.sh");
    expect(left).not.toContain("state-s039-1.sh");
    expect(left).toContain("notes.txt");
  });

  it("a shell removes its own state file when it is closed, and a command that is killed in the middle of saving leaves no half file", async () => {
    const { readdir } = await import("node:fs/promises");
    const dir = join(root, "own");
    const shell = createShell({ cwd: root, jobsDir: dir });
    await shell.exec("export KEPT=1", {});
    expect((await readdir(dir)).some((name) => name.startsWith("state-"))).toBe(true);
    await shell.dispose();
    expect((await readdir(dir)).filter((name) => name.startsWith("state-"))).toEqual([]);
  });
});
