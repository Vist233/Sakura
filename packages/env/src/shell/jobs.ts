// The commands that run apart from a session: one directory each, with a small record, so that a later session (or Sakura Code's /tasks) can find them.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "./contract.ts";
import { createLocalMachine, localFacts } from "./local-target.ts";

export interface JobRecord {
  id: string;
  pid: number;
  command: string;
  cwd: string;
  startedAt: string;
  /** The process start time at the moment it was started: a pid that has been given to another process later does not match it. */
  startTime: string | undefined;
  kind: "foreground" | "background";
  output: string;
  /** The process that started it (a session of Sakura Code is one process): its own tasks are the ones it says are left when it ends. */
  owner: string;
}

export interface JobInfo extends JobRecord {
  /** Something of it is still running (the command, or what it started with `&`). */
  running: boolean;
  exitCode?: number;
}

const SEVEN_DAYS = 7 * 24 * 3600;
const ONE_DAY = 24 * 3600;
const localMachine = createLocalMachine();

export const recordPath = (jobsDir: string, id: string): string => join(jobsDir, id, "meta.json");

export async function writeRecord(machine: Machine, jobsDir: string, record: JobRecord): Promise<void> {
  await machine.writeText(recordPath(jobsDir, record.id), JSON.stringify(record));
}

async function readRecord(machine: Machine, jobsDir: string, id: string): Promise<JobRecord | undefined> {
  const text = await machine.readText(recordPath(jobsDir, id));
  try {
    const record = text === undefined ? undefined : (JSON.parse(text) as JobRecord | null);
    return record && typeof record.pid === "number" ? record : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the command, or anything it started, is still running. A process that is the leader must also be the one that was recorded (a pid is given out again). */
async function stillRunning(machine: Machine, record: JobRecord): Promise<boolean> {
  if (await machine.isAlive(record.pid)) return !record.startTime || (await machine.startTime(record.pid)) === record.startTime; // a machine that cannot tell the start time of a process has none recorded
  return machine.groupAlive(record.pid);
}

/** The same, for this machine, at once: the status bar of Sakura Code must not wait. */
function stillRunningHere(record: JobRecord): boolean {
  if (localFacts.isAlive(record.pid)) return !record.startTime || localFacts.startTime(record.pid) === record.startTime;
  return localFacts.groupAlive(record.pid);
}

/** Stops a job and what it started, if it is still what was recorded. It asks the group to end, and kills it when it has not within the grace. Returns whether it was stopped. */
export async function stopJobOn(machine: Machine, jobsDir: string, id: string, options: { expectedStart?: string; killGraceMs?: number } = {}): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return false;
  const record = await readRecord(machine, jobsDir, id);
  if (!record || !(record.pid > 1) || !record.startTime) return false; // without the start time that was recorded it cannot be told that it is the same process: it is not stopped by name
  if (!(await stillRunning(machine, record))) return false;
  if ((await machine.isAlive(record.pid)) && (await machine.startTime(record.pid)) !== (options.expectedStart ?? record.startTime)) return false;
  await machine.signalGroup(record.pid, "TERM");
  const until = Date.now() + (options.killGraceMs ?? 1500);
  while (Date.now() < until && (await machine.groupAlive(record.pid))) await new Promise((resolve) => setTimeout(resolve, 50));
  // only the group that was stopped: if its leader is gone and something else has the number, it was not ours to kill
  if ((await machine.groupAlive(record.pid)) && (!(await machine.isAlive(record.pid)) || (await machine.startTime(record.pid)) === record.startTime)) await machine.signalGroup(record.pid, "KILL");
  return true;
}

/** Removes what nobody can use any more: the records of ended commands after seven days, the state files and half-written files after a week (a session that is idle for a day still has its state). */
export async function pruneJobs(machine: Machine, jobsDir: string, stopped: () => boolean = () => false): Promise<void> {
  for (const id of await machine.listDirectories(jobsDir)) {
    if (stopped()) return; // the session ended: nothing more is asked of the machine
    const dir = join(jobsDir, id);
    const record = await readRecord(machine, jobsDir, id);
    const age = await machine.ageSeconds(dir);
    const running = record ? await stillRunning(machine, record) : false;
    if (record && !running && age > SEVEN_DAYS) await machine.remove(dir);
    else if (!record && age > 3600) await machine.remove(dir);
    else if (record?.kind === "foreground" && !running && age > ONE_DAY) await machine.remove(dir);
  }
  for (const name of await machine.listFiles(jobsDir)) {
    if (/^state-.*\.(sh|tmp)$/.test(name) && (await machine.ageSeconds(join(jobsDir, name))) > SEVEN_DAYS) await machine.remove(join(jobsDir, name));
  }
}

/** The background tasks of a directory on this machine (what Sakura Code lists). */
export function listJobs(jobsDir: string): JobInfo[] {
  // synchronous on purpose: a status bar must not wait; a directory of a few small files is read
  const jobs: JobInfo[] = [];
  let ids: string[] = [];
  try {
    ids = readdirSync(jobsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  for (const id of ids) {
    let record: JobRecord | null;
    try {
      record = JSON.parse(readFileSync(recordPath(jobsDir, id), "utf8")) as JobRecord | null;
    } catch {
      continue;
    }
    if (!record || typeof record.pid !== "number" || typeof record.startedAt !== "string" || record.kind !== "background") continue;
    const endFile = join(jobsDir, id, "end");
    let exitCode: number | undefined;
    if (existsSync(endFile)) {
      const code = Number(readFileSync(endFile, "utf8"));
      if (Number.isFinite(code)) exitCode = code;
    }
    jobs.push({ ...record, owner: record.owner ?? "", running: stillRunningHere(record), ...(exitCode !== undefined ? { exitCode } : {}) });
  }
  return jobs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export async function stopJob(jobsDir: string, id: string, options: { expectedStart?: string; killGraceMs?: number } = {}): Promise<boolean> {
  return stopJobOn(localMachine, jobsDir, id, options);
}
