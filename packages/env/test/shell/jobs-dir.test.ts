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
