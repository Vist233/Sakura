// What the shell module needs from a machine: this one (local-target.ts), or another one reached through a runner (remote-machine.ts: a container, an ssh host).
export interface Started {
  pid: number;
  /** The start time of the process as the machine tells it (see `startTime`), taken when it was started. */
  startTime: string | undefined;
  /** Resolves when the process has ended; `code` is null when a signal ended it. */
  exited: Promise<{ code: number | null }>;
  /** Lets this process end without the command: from now on nothing here waits for it (it is a command of the background). */
  release(): void;
}

export interface MachineStart {
  /** The directory of this command's files: it is made, and the script, the command text and the output file are in it. */
  jobDir: string;
  /** The text of the script that bash runs. */
  script: string;
  /** The text of the command, kept in a file the script reads. */
  command: string;
  /** The directory the process starts in. */
  cwd: string;
  /** The text of the record kept next to the files (who, what, since when), given the pid and the start time once the process exists. */
  meta(pid: number, startTime: string | undefined): string;
  /** True: the environment of the process is only what the saved state gives it (so an `unset` is carried). False: it inherits the environment of this one. */
  clean: boolean;
}

export interface Machine {
  /** How often the output of a command in the foreground is looked at (default 100 ms). A machine that costs a round trip for each look asks for less. */
  readonly readIntervalMs?: number;
  /** The session is over: stop what this machine does by itself (looking for the end of commands). Commands in the background are not touched. */
  dispose?(): void;
  /** Starts `bash script` in a session of its own, with input from /dev/null and standard output and error appended to `<jobDir>/out`. It does not wait. */
  start(options: MachineStart): Started | Promise<Started>; // this machine answers at once; another one answers when the start has been done
  /** Sends a signal to the process group of `pid`, which is also the group of what the command started. */
  signalGroup(pid: number, signal: "TERM" | "KILL"): Promise<void>;
  isAlive(pid: number): Promise<boolean>;
  /** Whether anything is still running in the process group of `pid` (a command's `&` jobs outlive its shell). */
  groupAlive(pid: number): Promise<boolean>;
  /** A string that differs when the pid has been given to another process later (the start time of the process). Undefined when it is not running. */
  startTime(pid: number): Promise<string | undefined>;
  /** What the file holds from `offset` on, but at most the last `maxBytes` of it (a command can write faster than anyone reads); `skipped` says the start was left out. */
  readFrom(path: string, offset: number, maxBytes: number): Promise<{ bytes: Uint8Array; size: number; skipped: boolean }>;
  readText(path: string): Promise<string | undefined>;
  writeText(path: string, text: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  remove(path: string): Promise<void>;
  /** The names of the directories directly inside `dir` (none if it does not exist). */
  listDirectories(dir: string): Promise<string[]>;
  /** The names of the files directly inside `dir` (none if it does not exist). */
  listFiles(dir: string): Promise<string[]>;
  /** Seconds since the directory was last changed. */
  ageSeconds(path: string): Promise<number>;
}
