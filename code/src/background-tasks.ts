// Commands that run apart from the session (moved there after the time limit, or started there) and what the person can do about them: see them, stop them.
// They are left running when Sakura Code closes, so this is where a person finds them again.
import { defaultJobsDir, listJobs, stopJob } from "./framework.ts";
import type { JobInfo } from "./framework.ts";

/** Reading the list asks the system about each process, so the status bar, which asks often, gets the last answer for a moment. */
const CACHE_MS = 2000;
let cached: { directory: string; at: number; jobs: JobInfo[] } | undefined;

export function runningTasks(directory: string = defaultJobsDir(), now: number = Date.now()): JobInfo[] {
  if (!cached || cached.directory !== directory || now - cached.at > CACHE_MS) cached = { directory, at: now, jobs: listJobs(directory).filter((job) => job.running) };
  return cached.jobs;
}

export function forgetTasks(): void {
  cached = undefined;
}

function age(startedAt: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(startedAt)) / 1000));
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

/** The list as Markdown: a number, the command (cut), how long it has run, and where its output is. */
export function tasksReport(jobs: readonly JobInfo[], now: number = Date.now()): string {
  if (jobs.length === 0) return "No background tasks are running.";
  const rows = jobs.map((job, index) => `${index + 1}. \`${job.command.replace(/\s+/g, " ").slice(0, 60)}\` running for ${age(job.startedAt, now)} (pid ${job.pid})\n   output: ${job.output}`);
  return `Background tasks (they keep running when you leave):\n\n${rows.join("\n")}\n\nStop one with \`/tasks stop N\`, or all with \`/tasks stop all\`.`;
}

/** `/tasks`, `/tasks stop N`, `/tasks stop all`. Returns the text to show. */
export async function tasksCommand(args: string, directory: string = defaultJobsDir()): Promise<string> {
  forgetTasks();
  const jobs = runningTasks(directory);
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words[0] !== "stop") return tasksReport(jobs);
  const wanted = words[1];
  if (wanted === undefined) return "Say which task to stop: `/tasks stop N` or `/tasks stop all`.";
  const chosen = wanted === "all" ? jobs : jobs.filter((_job, index) => String(index + 1) === wanted);
  if (chosen.length === 0) return wanted === "all" ? "No background tasks are running." : `There is no task ${wanted}. ${tasksReport(jobs)}`;
  const results = await Promise.all(chosen.map((job) => stopJob(directory, job.id, { expectedStart: job.startTime ?? "" })));
  forgetTasks();
  const stopped = results.filter(Boolean).length;
  return stopped === chosen.length
    ? `Stopped ${stopped} background task${stopped === 1 ? "" : "s"}.`
    : `Stopped ${stopped} of ${chosen.length}; the others had already ended or their process was not the one recorded.`;
}

/** One line for the end of a run that is not interactive, or for leaving: what stays running. Empty when nothing does. */
export function leavingNote(jobs: readonly JobInfo[]): string {
  if (jobs.length === 0) return "";
  const pids = jobs.map((job) => job.pid).join(", ");
  return `${jobs.length} background task${jobs.length === 1 ? " is" : "s are"} still running (pid ${pids}). They keep running after you leave; stop one with kill -- -PID.`;
}
