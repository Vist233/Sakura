// The shell module: one process per command, state and output in files, commands that outlive a session. The rest of the package uses only what is exported here.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createLocalMachine } from "./local-target.ts";
import type { LocalSandbox } from "../sandbox.ts";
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
  foreground?: { started(pid: number, startTime?: string): void; ended(pid: number): void };
  /** Optional OS-level process sandbox wrapping every spawned shell command. */
  sandbox?: LocalSandbox;
}

/** Whether the path is a directory of this user, or is not there yet (a shared /tmp: somebody else may have made the name first). */
function usable(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isDirectory() && (!process.getuid || info.uid === process.getuid());
  } catch {
    return true;
  }
}

/**
 * The default place of the commands' files on this machine, shared by every session of the user, so that a later session finds what an earlier one left
 * (`SAKURA_JOBS_DIR` moves it). When the shared name in /tmp is taken by somebody else, it is a place in the home directory: the same for everyone who asks,
 * so what lists the tasks looks where the shell put them.
 */
export const defaultJobsDir = (): string => {
  if (process.env.SAKURA_JOBS_DIR) return process.env.SAKURA_JOBS_DIR;
  const shared = join(tmpdir(), `sakura-jobs-${process.getuid?.() ?? "user"}`);
  return usable(shared) ? shared : join(homedir(), ".sakura", "jobs");
};

/**
 * The directory holds the state of the shell (which has the environment, so also tokens) and the output of commands: it is the user's alone. One that exists
 * and is not (a link, another owner) is refused, because /tmp is shared.
 */
function privateDirectory(given: string): string {
  const path = resolve(given); // a relative path would mean another place to every process that is started somewhere else
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error(`${path} is not a directory of this user: the shell cannot keep its files there`);
  if ((info.mode & 0o077) !== 0) chmodSync(path, 0o700);
  return path;
}

export function createShell(options: LocalShellOptions): Shell {
  return createShellOn({ ...options, machine: createLocalMachine(options.sandbox ? { sandbox: options.sandbox } : undefined), jobsDir: privateDirectory(options.jobsDir ?? defaultJobsDir()) });
}
