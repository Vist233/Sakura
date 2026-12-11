import { existsSync, readdirSync, readFileSync } from "node:fs";
// The commands that run apart from a session: one directory each, with a small record, so that a later session (or Sakura Code's /tasks) can find them.
import { join } from "node:path";
import type { Machine } from "./contract.ts";
import { createLocalMachine } from "./local-target.ts";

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
}

export interface JobInfo extends JobRecord {
  /** Alive, in the background, and not ended. */
  running: boolean;
  exitCode?: number;
}

const SEVEN_DAYS = 7 * 24 * 3600;
const localMachine = createLocalMachine();

export const recordPath = (jobsDir: string, id: string): string => join(jobsDir, id, "meta.json");

export async function writeRecord(machine: Machine, jobsDir: string, record: JobRecord): Promise<void> {
  await machine.writeText(recordPath(jobsDir, record.id), JSON.stringify(record));
}

async function readRecord(machine: Machine, jobsDir: string, id: string): Promise<JobRecord | undefined> {
  const text = await machine.readText(recordPath(jobsDir, id));
  try {
    return text === undefined ? undefined : (JSON.parse(text) as JobRecord);
  } catch {
    return undefined;
  }
}

/** Stops a job and what it started, if the process is still the one that was recorded. Returns whether it was stopped. */
export async function stopJobOn(machine: Machine, jobsDir: string, id: string, options: { expectedStart?: string; killGraceMs?: number } = {}): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return false;
  const record = await readRecord(machine, jobsDir, id);
  if (!record || !machine.isAlive(record.pid)) return false;
  if (machine.startTime(record.pid) !== (options.expectedStart ?? record.startTime)) return false;
  machine.signalGroup(record.pid, "TERM");
  setTimeout(() => machine.signalGroup(record.pid, "KILL"), options.killGraceMs ?? 1500).unref();
  return true;
}

export async function pruneJobs(machine: Machine, jobsDir: string): Promise<void> {
  for (const id of await machine.listDirectories(jobsDir)) {
    const dir = join(jobsDir, id);
    const record = await readRecord(machine, jobsDir, id);
    const ended = await machine.exists(join(dir, "end"));
    if (ended && (await machine.ageSeconds(dir)) > SEVEN_DAYS) await machine.remove(dir);
    else if (!record && (await machine.ageSeconds(dir)) > 3600) await machine.remove(dir);
  }
}

/** The jobs of a directory on this machine (what Sakura Code lists). */
export function listJobs(jobsDir: string): JobInfo[] {
  // synchronous on purpose: the local machine's directory read is a few small files, and a status bar must not wait
  return listJobsSync(jobsDir);
}

export async function stopJob(jobsDir: string, id: string, options: { expectedStart?: string; killGraceMs?: number } = {}): Promise<boolean> {
  return stopJobOn(localMachine, jobsDir, id, options);
}

function listJobsSync(jobsDir: string): JobInfo[] {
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
    let record: JobRecord;
    try {
      record = JSON.parse(readFileSync(recordPath(jobsDir, id), "utf8")) as JobRecord;
    } catch {
      continue;
    }
    if (record.kind !== "background") continue;
    const endFile = join(jobsDir, id, "end");
    const ended = existsSync(endFile);
    const running = !ended && localMachine.isAlive(record.pid) && localMachine.startTime(record.pid) === record.startTime;
    let exitCode: number | undefined;
    if (ended) {
      const code = Number(readFileSync(endFile, "utf8"));
      if (Number.isFinite(code)) exitCode = code;
    }
    jobs.push({ ...record, running, ...(exitCode !== undefined ? { exitCode } : {}) });
  }
  return jobs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
