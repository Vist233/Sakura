// One shell per command, started where the last one ended. A command is a process of its own, in a session of its own; its output is a file from the first byte
// and its end is a file too. So a command that is slow is not in the way of the next one, and it does not need us to go on running.
import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import type { ExecResult, ProcessHandle } from "@sakura/kernel";
import type { Machine, Started } from "./contract.ts";
import { pruneJobs, writeRecord } from "./jobs.ts";
import type { JobRecord } from "./jobs.ts";
import { commandScript } from "./script.ts";
import { appendTail, lastChars } from "../tail.ts";

export interface ShellOptions {
  /** The directory the first command starts in. */
  cwd: string;
  machine: Machine;
  /** Where the commands' directories are (their scripts, output files and records). */
  jobsDir: string;
  /** How long a stopped command gets to end by itself before its group is killed (default 1500). */
  killGraceMs?: number;
  /** False: each command starts from nothing and leaves nothing (a shell with no state). Default true. */
  carryState?: boolean;
  /** A command in the background that writes more than this to its output is stopped (default 5 GB). */
  outputCapBytes?: number;
  /** Told when a command in the foreground starts and ends, so that the host can stop it when the whole process is ended. */
  foreground?: { started(pid: number, startTime?: string): void; ended(pid: number): void };
}

export interface ShellExecOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onTimeout?: "interrupt" | "background";
  onOutput?: (output: string) => void;
}

export interface Shell {
  /** The directory where the files of the commands are, as it was made (a given one, or the shared one, or one of this session's own). */
  readonly jobsDirectory: string;
  exec(command: string, options: ShellExecOptions): Promise<ExecResult>;
  /** A command that runs apart: it does not use or change the state the foreground commands carry. */
  spawn(command: string, options: { cwd?: string; signal?: AbortSignal }): ProcessHandle;
  /** A second shell on the same machine: its commands do not wait for this one's, and its directory and variables are its own. It ends with this one at the latest. */
  another(): Shell;
  /** Stops the commands the session is waiting for. The ones in the background are left running. */
  dispose(): Promise<void>;
}

const POLL_MS = 100;
const DEFAULT_CAP = 5 * 1024 ** 3;
/** One look reads at most this much: a command that writes faster than it is read costs the start of its output, not the memory of the process. */
const MAX_READ_BYTES = 16 * 1024 ** 2;

interface Running {
  record: JobRecord;
  dir: string;
  pid: number;
  exited: Promise<{ code: number | null }>;
  output: string;
  size: number;
  stopped: boolean;
  /** Its output passed the size limit and it was stopped for that. */
  capped: boolean;
  /** The command went to the background: the state it saves at its end is not the state of the shell any more. */
  moved: boolean;
  release(): void;
  /** The machine has started the process: its pid is known from here on (a remote machine learns it a moment after the start). */
  ready: Promise<void>;
  /** The state file that this command replaced as the shell's: nobody needs it, and it is removed with the directory of the command. */
  stale?: string | undefined;
  /** Reads what the command has written since the last look; returns the output so far. */
  look(): Promise<string>;
  finish(): Promise<ExecResult>;
  kill(): void;
  done: boolean;
}

async function isSameGroup(machine: Machine, pid: number | undefined, startTime: string | undefined): Promise<boolean> {
  if (pid === undefined || !(await machine.groupAlive(pid))) return false;
  if (!startTime) return true;
  return !(await machine.isAlive(pid)) || (await machine.startTime(pid)) === startTime;
}

export function createShell(options: ShellOptions): Shell {
  const { machine, jobsDir } = options;
  const graceMs = options.killGraceMs ?? 1500;
  const cap = options.outputCapBytes ?? DEFAULT_CAP;
  const carryState = options.carryState !== false;
  let state: string | undefined; // the state file of the last foreground command that ended: the next one starts from it
  let stateNumber = 0;
  const shellId = randomBytes(3).toString("hex");
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const others: Shell[] = [];
  const foreground = new Set<Running>();
  const inflight = new Set<Promise<unknown>>();
  let pruned = false;

  function begin(command: string, kind: JobRecord["kind"], cwd: string | undefined, carry: boolean): Running {
    if (!pruned) {
      pruned = true; // once, at the first command: a session that runs nothing asks nothing of the machine
      void pruneJobs(machine, jobsDir, () => closed).catch(() => undefined);
    }
    const id = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    const dir = join(jobsDir, id);
    const stateOut = carry && carryState ? join(jobsDir, `state-${shellId}-${++stateNumber}.sh`) : undefined;
    const record: Omit<JobRecord, "pid" | "startTime"> = { id, command, cwd: cwd ?? options.cwd, startedAt: new Date().toISOString(), kind, output: join(dir, "out"), owner: String(process.pid) };
    let startedPromise: Started | Promise<Started>;
    try {
      startedPromise = machine.start({
        jobDir: dir,
        script: commandScript({ jobDir: dir, stateIn: carry && carryState ? state : undefined, stateOut, cwd }),
        command,
        cwd: options.cwd,
        clean: carry && carryState && state !== undefined,
        meta: (pid, startTime) => JSON.stringify({ ...record, pid, startTime }),
      });
    } catch (error) {
      startedPromise = Promise.reject(error); // a start that fails is the same for every machine: the command's own result says so
    }
    let startedHandle: Started | undefined;
    let decoder = new StringDecoder("utf8");
    let reading: Promise<void> = Promise.resolve();
    const running: Running = {
      record: { ...record, pid: 0, startTime: undefined },
      dir,
      pid: 0,
      exited: undefined as unknown as Promise<{ code: number | null }>,
      ready: undefined as unknown as Promise<void>,
      output: "",
      size: 0,
      stopped: false,
      capped: false,
      moved: false,
      release: () => startedHandle?.release(),
      done: false,
      // one look at a time: two that read from the same place would both add what they read
      look() {
        // a read that fails is the failure of that look only: the next one starts again from the same place
        const mine = reading
          .catch(() => undefined)
          .then(async () => {
            const { bytes, size, skipped } = await machine.readFrom(running.record.output, running.size, MAX_READ_BYTES);
            running.size = size;
            if (skipped) decoder = new StringDecoder("utf8"); // the start of what came is left out, so a character may be cut
            if (bytes.length > 0) running.output = appendTail(running.output, decoder.write(bytes));
          });
        reading = mine;
        return mine.then(() => running.output);
      },
      async finish() {
        let code: number | null;
        try {
          ({ code } = await running.exited);
        } catch (error) {
          if (!(error instanceof Error && error.name === "StartFailed")) throw error; // contact was lost, or the runner failed: nothing is known of how it ended
          running.done = true; // it could not be started: that is its result
          return { exitCode: null, output: error instanceof Error ? error.message : String(error), timedOut: false };
        }
        // independent of each other, so they go together (over a runner that is one call, which costs a round trip)
        const [, written, , saved] = await Promise.all([
          running.look(),
          machine.readText(join(dir, "end")),
          stateOut ? machine.remove(`${stateOut}.tmp`) : undefined, // a command that was killed in the middle of saving
          stateOut ? machine.exists(stateOut) : false,
        ]);
        running.output += decoder.end();
        running.done = true;
        const exitCode = written !== undefined && written.trim() !== "" ? Number(written) : code;
        if (stateOut && saved) {
          if (running.moved || closed)
            await machine.remove(stateOut); // the state of a command that moved is not the shell's; a closed session keeps no state
          else {
            running.stale = state; // the state before this one: removed with the files of this command
            state = stateOut;
          }
        }
        // bash names the files of the script in its errors ("…/script.sh: line 3: …"): the person's command is what the model knows, so only its line stays
        const named = new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(?:script|cmd)\\.sh: line (\\d+): `, "g");
        const note = running.capped ? "\n[The output passed its size limit: the command was stopped.]" : "";
        return { exitCode, output: lastChars(running.output).replace(named, "line $1: ") + note, timedOut: false };
      },
      kill() {
        running.stopped = true;
        // a stop that cannot be done (the machine cannot be reached) is not an error of whoever asked: what the command did is said by its own end
        void running.ready
          .then(async () => {
            if (!(await isSameGroup(machine, running.pid, running.record.startTime))) return; // nothing is left of it, or the pid now belongs to another process
            await machine.signalGroup(running.pid, "TERM");
            setTimeout(() => {
              // a group keeps its number while anything of it lives, and its leader must still be ours
              void isSameGroup(machine, running.pid, running.record.startTime)
                .then(async (alive) => {
                  if (alive) await machine.signalGroup(running.pid, "KILL");
                })
                .catch(() => undefined);
            }, graceMs).unref();
          })
          .catch(() => undefined);
      },
    };
    const apply = (started: Started) => {
      startedHandle = started;
      running.pid = started.pid;
      running.record = { ...record, pid: started.pid, startTime: started.startTime };
      if (kind === "background") started.release();
      return started;
    };
    // a machine that answers at once (this one) has its pid known as soon as the call returns; another one, when the start has been done
    const startedNow = startedPromise instanceof Promise ? undefined : apply(startedPromise);
    running.ready = startedNow ? Promise.resolve() : (startedPromise as Promise<Started>).then(apply).then(() => undefined);
    running.exited = startedNow ? Promise.resolve(startedNow.exited) : (startedPromise as Promise<Started>).then((started) => started.exited);
    // a start that failed is the command's own result, said by `execute`; a background command that cannot be started is said when it is waited for
    running.ready.catch(() => undefined);
    running.exited.catch(() => undefined);
    return running;
  }

  /**
   * A handle for a command that goes on without us. `wait()` does not keep the process alive: the command is independent of it, and a program that only waits for
   * the handle ends before the command does (the commands of Sakura Code are not waited for after the run).
   */
  function handleOf(running: Running, completion: Promise<ExecResult>): ProcessHandle {
    return {
      // a machine that is not this one learns the pid a moment after the start
      get pid() {
        return running.pid;
      },
      outputFile: running.record.output,
      wait: () => completion,
      kill: () => running.kill(),
      get finished() {
        return running.done;
      },
    };
  }

  /** The commands in the background that are followed, looked at together once a second (so a machine that costs a call for each look can ask about them in one call). */
  const followed = new Set<Running>();
  let followTimer: NodeJS.Timeout | undefined;
  const watchCaps = (): void => {
    for (const running of followed) {
      void running
        .look()
        .then(() => {
          if (running.size > cap && !running.stopped) {
            running.capped = true;
            running.kill();
          }
        })
        .catch(() => undefined); // a read that fails is said by the end of the command
    }
  };

  /** Follows a command in the background to its end: the cap on its output, and the result. */
  function follow(running: Running): Promise<ExecResult> {
    followed.add(running);
    followTimer ??= setInterval(watchCaps, 1000).unref();
    return running
      .finish()
      .then((result) => (running.stopped ? { ...result, exitCode: null } : result)) // stopped by a signal of ours: there is no exit code of its own
      .finally(() => {
        followed.delete(running);
        if (followed.size === 0) {
          clearInterval(followTimer);
          followTimer = undefined;
        }
      });
  }

  async function execute(command: string, opts: ShellExecOptions): Promise<ExecResult> {
    if (closed) return { exitCode: null, output: "the shell is closed", timedOut: false };
    if (opts.signal?.aborted) return { exitCode: null, output: "", timedOut: false };
    const running = begin(command, "foreground", opts.cwd, true);
    foreground.add(running);
    try {
      // a cancel does not wait for a start that has not been answered (a stuck daemon, every place busy): the command is stopped when the start does answer
      const aborted = await Promise.race([running.ready.then(() => false), new Promise<boolean>((resolve) => opts.signal?.addEventListener("abort", () => resolve(true), { once: true }))]);
      if (aborted) {
        running.kill();
        foreground.delete(running);
        return { exitCode: null, output: "", timedOut: false };
      }
    } catch (error) {
      foreground.delete(running);
      // a machine that could not be reached says so as an error (nothing is known about the command); any other failure to start is the command's own result
      if (error instanceof Error && error.name === "RemoteConnectionError") throw error;
      return { exitCode: null, output: error instanceof Error ? error.message : String(error), timedOut: false };
    }
    options.foreground?.started(running.pid, running.record.startTime);
    const ended = () => {
      foreground.delete(running);
      options.foreground?.ended(running.pid);
    };
    let reason: "timeout" | "abort" | "end" = "end";
    let interval: NodeJS.Timeout | undefined;
    let outcome: "end" | "timeout" | "abort";
    try {
      outcome = await new Promise<"end" | "timeout" | "abort">((resolve, reject) => {
        running.exited.then(() => resolve("end"), reject); // the machine lost contact: the call ends with that
        const timer = opts.timeoutMs !== undefined ? setTimeout(() => resolve("timeout"), opts.timeoutMs) : undefined;
        const onAbort = () => resolve("abort");
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        if (opts.signal?.aborted) onAbort(); // it was aborted while the start was being done
        interval = setInterval(() => {
          void running
            .look()
            .then((text) => {
              opts.onOutput?.(lastChars(text, 20_000));
              // a command in the foreground that prints without end would fill the disk for the whole of its limit
              if (running.size > cap && !running.stopped) {
                running.capped = true;
                running.kill();
              }
            })
            .catch(() => undefined); // a read that fails is said by the end of the command
        }, machine.readIntervalMs ?? POLL_MS);
        const cleanUp = () => {
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
        };
        running.exited.then(cleanUp, cleanUp);
      });
    } catch (error) {
      clearInterval(interval);
      foreground.delete(running);
      options.foreground?.ended(running.pid);
      throw error;
    }
    reason = outcome;
    clearInterval(interval);
    if (reason === "end") {
      const result = await running.finish();
      ended();
      // what the command started with `&` goes on after it: it is then a command of the background, found in the list and stopped by name, not lost with its files
      if (await isSameGroup(machine, running.pid, running.record.startTime))
        await Promise.all([writeRecord(machine, jobsDir, { ...running.record, kind: "background" }), running.stale ? machine.remove(running.stale) : undefined]).catch(() => undefined);
      else await Promise.all([machine.remove(running.dir), running.stale ? machine.remove(running.stale) : undefined]).catch(() => undefined);
      return result;
    }
    await running.look();
    // an abort or a dispose that came while the output was read stops the command: it is not moved
    if (reason === "timeout" && opts.onTimeout === "background" && !closed && !opts.signal?.aborted) {
      // not stopped: it becomes a command of the background, and the next command starts from the state this one started from
      running.moved = true;
      running.release();
      ended();
      await machine.writeText(`${running.dir}/moved`, "").catch(() => undefined); // the script then does not save its state: this host may be gone when the command ends
      await writeRecord(machine, jobsDir, { ...running.record, kind: "background" }).catch(() => undefined); // not listed, but it goes on and its end is still reported
      const completion = follow(running);
      completion.catch(() => undefined); // a caller that never waits must not cause an unhandled rejection
      return { exitCode: null, output: lastChars(running.output), timedOut: false, background: handleOf(running, completion) };
    }
    running.kill();
    const result = await running.finish();
    ended();
    // bash reports a command that a signal ended ("Terminated: 15"): we sent it, so it is not news
    result.output = result.output.replace(/(^|\n)(?:[^\n]*: line \d+: )?(?:\d+ )?(?:Terminated|Killed)(?:: \d+)?(?: [^\n]*)?\n?$/, "$1");
    const note = reason === "timeout" ? `[Still running after ${(opts.timeoutMs ?? 0) / 1000} seconds: interrupted.]` : "[Interrupted.]";
    const text = result.output === "" || result.output.endsWith("\n") ? `${result.output}${note}` : `${result.output}\n${note}`;
    await Promise.all([machine.remove(running.dir), running.stale ? machine.remove(running.stale) : undefined]).catch(() => undefined);
    return { exitCode: result.exitCode, output: text, timedOut: reason === "timeout" };
  }

  return {
    jobsDirectory: jobsDir,
    exec(command, opts = {}) {
      const result = queue.then(() => execute(command, opts));
      queue = result.catch(() => undefined);
      inflight.add(result);
      void result.finally(() => inflight.delete(result)).catch(() => undefined);
      return result;
    },
    spawn(command, opts) {
      if (closed) throw new Error("the shell is closed");
      const running = begin(command, "background", opts.cwd, false);
      const completion = follow(running);
      completion.catch(() => undefined); // a caller that never waits must not cause an unhandled rejection
      const stop = () => running.kill();
      if (opts.signal?.aborted) stop();
      else opts.signal?.addEventListener("abort", stop, { once: true });
      void completion.finally(() => opts.signal?.removeEventListener("abort", stop)).catch(() => undefined);
      return handleOf(running, completion);
    },
    another() {
      if (closed) throw new Error("the shell is closed");
      const { dispose: _ours, ...shared } = machine; // the machine is let go by the first shell only
      const next = createShell({ ...options, machine: shared });
      others.push(next);
      return next;
    },
    async dispose() {
      closed = true;
      for (const running of [...foreground]) running.kill();
      await Promise.allSettled([...foreground].map((running) => running.exited)); // one that was lost is not a reason to keep the session open
      await Promise.allSettled([...inflight]); // each one removes what it made
      await Promise.allSettled(others.map((other) => other.dispose())); // one that cannot be cleaned up is not in the way of the rest
      if (state) await machine.remove(state);
      state = undefined;
      machine.dispose?.();
    },
  };
}
