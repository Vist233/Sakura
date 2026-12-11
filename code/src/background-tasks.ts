// Commands that run apart from the session (moved there after the time limit, or started there) and what the person can do about them: see them, stop them.
// They are left running when Sakura Code closes, so this is where a person finds them again.
import { defaultJobsDir, listJobs, stopJob } from "./framework.ts";
import type { JobInfo } from "./framework.ts";

/** Reading the list asks the system about each process, so the status bar, which asks often, gets the last answer for a moment. */
const CACHE_MS = 2000;
let cached: { directory: string; at: number; jobs: JobInfo[] } | undefined;
/** What the person was last shown: `/tasks stop 2` means the task that was number 2 then, also when an earlier one has ended since. */
let shown: JobInfo[] = [];

export function runningTasks(directory: string = defaultJobsDir(), now: number = Date.now()): JobInfo[] {
  if (!cached || cached.directory !== directory || now - cached.at > CACHE_MS) cached = { directory, at: now, jobs: listJobs(directory).filter((job) => job.running) };
  return cached.jobs;
}

/** The tasks this session started: the ones that are left when it ends (the list holds those of earlier sessions too). */
export const ownTasks = (jobs: readonly JobInfo[]): JobInfo[] => jobs.filter((job) => job.owner === String(process.pid));

export function forgetTasks(): void {
  cached = undefined;
}

function age(startedAt: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(startedAt)) / 1000));
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

/** The list as Markdown: a number, the command (cut), how long it has run, and where its output is. The numbers are remembered for `/tasks stop N`. */
export function tasksReport(jobs: readonly JobInfo[], now: number = Date.now()): string {
  shown = [...jobs];
  if (jobs.length === 0) return "No background tasks are running.";
  const rows = jobs.map(
    (job, index) =>
      `${index + 1}. \`${job.command.replace(/\s+/g, " ").slice(0, 60)}\` running for ${age(job.startedAt, now)} (pid ${job.pid}${job.owner === String(process.pid) ? "" : ", from an earlier session"})\n   output: ${job.output}`,
  );
  return `Background tasks (they keep running when you leave):\n\n${rows.join("\n")}\n\nStop one with \`/tasks stop N\`, or all of them with \`/tasks stop all\`.`;
}

/** `/tasks`, `/tasks stop N`, `/tasks stop all`. Returns the text to show. */
export async function tasksCommand(args: string, directory: string = defaultJobsDir(), remote = false): Promise<string> {
  // with --ssh or --docker the commands run on the other machine and so do its tasks: they keep running there, and the agent can list and stop them with its own tools
  if (remote)
    return "This session runs its commands on another machine, so its background tasks are on the other machine, not in this list. Ask the agent to list them (ps) or stop them (kill), or do it there yourself.";
  forgetTasks();
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words[0] !== "stop") return tasksReport(runningTasks(directory));
  const wanted = words[1];
  if (wanted === undefined) return "Say which task to stop: `/tasks stop N` or `/tasks stop all`.";
  let chosen: JobInfo[];
  if (wanted === "all") {
    chosen = runningTasks(directory);
    if (chosen.length === 0) return "No background tasks are running.";
  } else {
    if (shown.length === 0) shown = runningTasks(directory); // nothing was shown yet: the numbers are those of the list as it is now
    const job = shown[Number(wanted) - 1];
    if (!job) return `There is no task ${wanted} in the list you were shown. ${tasksReport(runningTasks(directory))}`;
    chosen = [job];
  }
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
