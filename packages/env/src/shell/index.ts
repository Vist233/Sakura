// The shell module: one process per command, state and output in files, commands that outlive a session. The rest of the package uses only what is exported here.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createLocalMachine } from "./local-target.ts";
import { createShell as createShellOn } from "./run.ts";
import type { Shell, ShellExecOptions } from "./run.ts";

export type { JobInfo } from "./jobs.ts";
export { listJobs, stopJob } from "./jobs.ts";
export type { Shell, ShellExecOptions };

export interface LocalShellOptions {
  cwd: string;
  /** Where the commands' files are kept (default: a directory of this user in the temporary directory). */
  jobsDir?: string;
  killGraceMs?: number;
  carryState?: boolean;
  outputCapBytes?: number;
  foreground?: { started(pid: number): void; ended(pid: number): void };
}

/** The default place of the commands' files on this machine, shared by every session of the user, so that a later session finds what an earlier one left (`SAKURA_JOBS_DIR` moves it). */
export const defaultJobsDir = (): string => process.env.SAKURA_JOBS_DIR || join(tmpdir(), `sakura-jobs-${process.getuid?.() ?? "user"}`);

/**
 * The directory holds the state of the shell (which has the environment, so also tokens) and the output of commands: it is the user's alone. One that exists
 * and is not (a link, another owner) is refused, because /tmp is shared.
 */
function privateDirectory(given: string, fallback: boolean): string {
  const path = resolve(given); // a relative path would mean another place to every process that is started somewhere else
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error(`${path} is not a directory of this user: the shell cannot keep its files there`);
    if ((info.mode & 0o077) !== 0) chmodSync(path, 0o700);
    return path;
  } catch (error) {
    // somebody else made the shared name first (a shared /tmp): this session keeps its files in a directory of its own, and is not found by later sessions
    if (!fallback) throw error;
    return mkdtempSync(join(tmpdir(), `sakura-jobs-${process.getuid?.() ?? "user"}-`));
  }
}

export function createShell(options: LocalShellOptions): Shell {
  return createShellOn({ ...options, machine: createLocalMachine(), jobsDir: privateDirectory(options.jobsDir ?? defaultJobsDir(), options.jobsDir === undefined) });
}
