// A conversation that left many commands running: the list of them is asked for at every start and every two seconds, so it must not start a program for each.
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listJobs } from "../../src/index.ts";
import { localFacts } from "../../src/shell/local-target.ts";

let dir: string;
const pids: number[] = [];
const path = process.env.PATH;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "many-tasks-"));
});
afterEach(async () => {
  process.env.PATH = path;
  for (const pid of pids.splice(0)) process.kill(-pid, "SIGKILL");
  await rm(dir, { recursive: true, force: true });
});

it("asks the system once for all living tasks, and still tells a process that only has the number of an old one", async () => {
  for (let i = 0; i < 20; i++) {
    const pid = spawn("sleep", ["60"], { detached: true, stdio: "ignore" }).pid as number;
    pids.push(pid);
    const startTime = i === 7 ? "Mon Jan  1 00:00:00 2001" : localFacts.startTime(pid);
    await mkdir(join(dir, "jobs", `j${i}`), { recursive: true });
    await writeFile(
      join(dir, "jobs", `j${i}`, "meta.json"),
      JSON.stringify({ id: `j${i}`, pid, command: "sleep 60", cwd: "/", startedAt: new Date(i).toISOString(), startTime, kind: "background", output: "", owner: "" }),
    );
  }
  const count = join(dir, "count");
  await mkdir(join(dir, "bin"));
  await writeFile(join(dir, "bin", "ps"), `#!/bin/sh\necho x >> '${count}'\nPATH='${path}' exec ps "$@"\n`);
  await chmod(join(dir, "bin", "ps"), 0o755);
  process.env.PATH = `${join(dir, "bin")}:${path}`;
  const jobs = listJobs(join(dir, "jobs"));
  expect(jobs.filter((job) => !job.running).map((job) => job.id)).toEqual(["j7"]);
  expect(jobs).toHaveLength(20);
  expect((await readFile(count, "utf8")).trim().split("\n")).toHaveLength(1);
});
