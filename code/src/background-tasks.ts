// Commands that run apart from the session (moved there after the time limit, or started there) and what the person can do about them: see them, stop them.
// They are left running when Sakura Code closes. The tasks of a conversation are in the directory of that conversation: the list, the count and the question on leaving read only that one;
// resuming the conversation shows them again. `/tasks all` is the one command that looks at every conversation.
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { defaultJobsDir, listJobs, stopJob } from "./framework.ts";
import type { JobInfo } from "./framework.ts";

/** A task, and the directory it is in (the directory of its conversation): a stop must reach the right one. */
export type Task = JobInfo & { directory: string };

/** Where the tasks of a conversation are. */
export const tasksDirectory = (sessionId: string): string => join(defaultJobsDir(), sessionId);

/** Reading the list asks the system about each process, so the status bar, which asks often, gets the last answer for a moment. */
const CACHE_MS = 2000;
let cached: { directory: string; at: number; jobs: Task[] } | undefined;
/** What the person was last shown: `/tasks stop 2` means the task that was number 2 then, also when an earlier one has ended since. */
let shown: Task[] = [];

const runningIn = (directory: string): Task[] =>
  listJobs(directory)
    .filter((job) => job.running)
    .map((job) => ({ ...job, directory }));

export function runningTasks(directory: string, now: number = Date.now()): Task[] {
  if (!cached || cached.directory !== directory || now - cached.at > CACHE_MS) cached = { directory, at: now, jobs: runningIn(directory) };
  return cached.jobs;
}

/** What runs in every conversation (and in the root itself, where the older versions put their tasks). Only when it is asked for: it opens every directory. */
function allRunningTasks(root: string): Task[] {
  let names: string[] = [];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return [...runningIn(root), ...names.flatMap((name) => runningIn(join(root, name)))];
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

/** The list as Markdown: a number, the command (cut), how long it has run, and where its output is. The numbers are remembered for `/tasks stop N`. */
export function tasksReport(jobs: readonly Task[], now: number = Date.now(), withConversation = false): string {
  shown = [...jobs];
  if (jobs.length === 0) return "No background tasks are running.";
  const rows = jobs.map(
    (job, index) =>
      `${index + 1}. \`${job.command.replace(/\s+/g, " ").slice(0, 60)}\` running for ${age(job.startedAt, now)} (pid ${job.pid}${withConversation ? `, conversation ${basename(job.directory).slice(0, 8)}` : ""})\n   output: ${job.output}`,
  );
  return `Background tasks (they keep running when you leave):\n\n${rows.join("\n")}\n\nStop one with \`/tasks stop N\`, or all of them with \`/tasks stop all\`.`;
}

/** `/tasks`, `/tasks all`, `/tasks stop N`, `/tasks stop all`. Returns the text to show. `directory` is the one of the conversation, `root` the one of all of them. */
export async function tasksCommand(args: string, directory: string, remote = false, root: string = defaultJobsDir()): Promise<string> {
  // with --ssh or --docker the commands run on the other machine and so do its tasks: they keep running there, and the agent can list and stop them with its own tools
  if (remote)
    return "This session runs its commands on another machine, so its background tasks are on the other machine, not in this list. Ask the agent to list them (ps) or stop them (kill), or do it there yourself.";
  forgetTasks();
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words[0] === "all") return tasksReport(allRunningTasks(root), Date.now(), true);
  if (words[0] !== "stop") return tasksReport(runningTasks(directory));
  const wanted = words[1];
  if (wanted === undefined) return "Say which task to stop: `/tasks stop N` or `/tasks stop all`.";
  let chosen: Task[];
  if (wanted === "all") {
    chosen = runningTasks(directory);
    if (chosen.length === 0) return "No background tasks are running.";
  } else {
    if (shown.length === 0) shown = runningTasks(directory); // nothing was shown yet: the numbers are those of the list as it is now
    const job = shown[Number(wanted) - 1];
    if (!job) return `There is no task ${wanted} in the list you were shown. ${tasksReport(runningTasks(directory))}`;
    chosen = [job];
  }
  const results = await Promise.all(chosen.map((job) => stopJob(job.directory, job.id, { expectedStart: job.startTime ?? "" })));
  forgetTasks();
  const stopped = results.filter(Boolean).length;
  return stopped === chosen.length
    ? `Stopped ${stopped} background task${stopped === 1 ? "" : "s"}.`
    : `Stopped ${stopped} of ${chosen.length}; the others had already ended or their process was not the one recorded.`;
}

/** One line for the end of a run that is not interactive, or for leaving: what stays running. Empty when nothing does. */
export function leavingNote(jobs: readonly Task[]): string {
  if (jobs.length === 0) return "";
  const pids = jobs.map((job) => job.pid).join(", ");
  return `${jobs.length} background task${jobs.length === 1 ? " is" : "s are"} still running (pid ${pids}). They keep running after you leave; stop one with kill -- -PID.`;
}
