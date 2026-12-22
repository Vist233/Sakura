import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { isInside, OutsideDirectoryError, realLocation } from "./confine.ts";
import { createLocalSandbox } from "./sandbox.ts";
import type { SandboxOptions } from "./sandbox.ts";
import { createShell } from "./shell/index.ts";
import type { ShellEnvironment } from "./own-shell.ts";
import type { Environment, FileInfo } from "@sakura/kernel";
import { localFacts } from "./shell/local-target.ts";

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // the group is already gone
  }
}

// Commands run in their own process group, so that stopping one stops everything it started. (A command that starts a session of its own, with
// setsid for example, leaves the group and is not reached by that; to stop everything, run the commands in a container.)
// They would also outlive a host process that is stopped without closing the environment
// (Ctrl-C, process.exit, a script that ends while a background command still runs). Every group still running is stopped when the host exits.
const liveGroups = new Map<number, string | undefined>();
let exitHooked = false;

function stopAllGroups(): void {
  for (const [pid, startTime] of liveGroups) {
    if (!localFacts.groupAlive(pid)) continue;
    // a process that exited and had its pid reused must not be killed by the exit hook
    if (startTime && localFacts.isAlive(pid) && localFacts.startTime(pid) !== startTime) continue;
    killGroup(pid, "SIGKILL");
  }
}

function trackGroup(pid: number, startTime?: string): void {
  liveGroups.set(pid, startTime);
}
function untrackGroup(pid: number): void {
  liveGroups.delete(pid);
}

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", stopAllGroups);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const onSignal = () => {
      stopAllGroups();
      process.removeListener(signal, onSignal);
      // with no other handler the signal would have ended the process; our handler must not turn that into "keeps running"
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}

export interface LocalOptions {
  /**
   * Keep every file operation inside the working directory: reading, writing, listing and the directory of a command are refused (OutsideDirectoryError)
   * for a path outside it, however it is written (absolute, with .., through a link). This is a boundary for the file tools. It is not a sandbox: a shell
   * command can still reach anything this process can, so with a shell tool use it together with the review, or without a shell tool at all.
   * It guards against honest mistakes and a model that wanders, not against a program that races the check.
   */
  confine?: boolean;
  /**
   * Every command is a process of its own. With the default (true) each starts where the last one ended, so `cd`, `export` and functions carry over to the
   * next command (not variables that were not exported). `false` starts every command from nothing. `spawn` never carries or changes that state (background
   * commands, parallel work).
   */
  persistentShell?: boolean;
  /** Where the files of the commands are kept (their output, and what lists them for a later session). Default: a directory of this user in the temporary directory. */
  jobsDir?: string;
  /** OS-level process sandbox (macOS Seatbelt / Linux bwrap). Forces `confine: true` and fails closed if the host primitive is unavailable. */
  sandbox?: boolean | SandboxOptions;
}

/**
 * Makes a directory and the ones above it. Not `recursive: true` of Node: for a path like /proc/001/work it tries again and again for ever (the system says "not
 * there" for a directory whose parent is there), and a model that makes up such a path would hang its agent for good.
 */
async function makeDirectories(path: string): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && dirname(path) !== path) {
      await makeDirectories(dirname(path));
      await mkdir(path).catch(orThere(path)); // somebody else may have made it meanwhile
    } else await orThere(path)(error);
  }
}
/** An error is none when the directory is there (which one it is differs: it exists, the disk is read-only, no permission above it). */
const orThere = (path: string) => async (error: unknown) => {
  if (!(await stat(path).catch(() => undefined))?.isDirectory()) throw error;
};

/** The environment tools run in by default: this machine, with the permissions of this process. It confines nothing unless `confine` is set. */
export function createLocalEnvironment(cwd: string, options: LocalOptions = {}): ShellEnvironment {
  const root = resolve(cwd);
  const sandboxOpts = options.sandbox === true ? {} : options.sandbox || undefined;
  const confine = options.confine === true || sandboxOpts !== undefined;
  /** Where the output files of the commands of this environment are: outside the working directory, and the model is told to read them. */
  let outputRoot: string | undefined;
  // only the output file of a command (`<dir>/<id>/out`): not the state files, which hold the environment, nor what other commands keep there
  const inOutputRoot = (absolute: string): boolean => outputRoot !== undefined && isInside(outputRoot, absolute) && /^[A-Za-z0-9_-]+\/out$/.test(absolute.slice(outputRoot.length + 1));
  const resolvePath = (path: string): string => {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path);
    if (confine && !isInside(root, absolute) && !inOutputRoot(absolute)) throw new OutsideDirectoryError(absolute, root);
    return absolute;
  };
  let realRoot: Promise<string> | undefined;
  /** For file operations: the text check of resolvePath, and then where the path really is, because a link inside the folder can lead out of it. */
  const checked = async (path: string, forWriting = false): Promise<string> => {
    const absolute = resolvePath(path);
    if (confine && inOutputRoot(absolute)) {
      if (forWriting) throw new OutsideDirectoryError(absolute, root); // the output files may be read, not written
      return absolute;
    }
    if (confine) {
      realRoot ??= realpath(root);
      const real = await realLocation(absolute, root);
      if (!isInside(await realRoot, real) || sandbox?.isDenied(real)) throw new OutsideDirectoryError(absolute, root);
      if (forWriting && sandbox?.isReadOnly(real)) throw new Error(`${absolute} is read-only in the sandbox: .git and .agents run or are read later outside it`);
    }
    return absolute;
  };
  const sandbox = sandboxOpts ? createLocalSandbox(root, options.jobsDir, sandboxOpts) : undefined;
  let shell: ReturnType<typeof createShell>;
  try {
    // Every command is a process of its own, started where the last one ended (src/shell). Commands in the background are left running when the session ends.
    shell = createShell({
      cwd: root,
      ...(sandbox ? { jobsDir: sandbox.jobsDir, sandbox } : options.jobsDir !== undefined ? { jobsDir: options.jobsDir } : {}),
      carryState: options.persistentShell !== false,
      foreground: { started: trackGroup, ended: untrackGroup },
    });
  } catch (error) {
    sandbox?.cleanup();
    throw error;
  }
  outputRoot = resolve(shell.jobsDirectory); // the output files of the commands: the model reads them, also in a confined environment

  const commandsOf = (on: typeof shell): Pick<Environment, "exec" | "spawn"> => ({
    spawn: (command, options) => on.spawn(command, { ...(options.cwd ? { cwd: resolvePath(options.cwd) } : {}), ...(options.signal ? { signal: options.signal } : {}) }),
    exec: async (command, options) => {
      hookExit(); // before the command is started: a signal that comes while it is being started must find the hook
      return on.exec(command, {
        ...(options.cwd ? { cwd: resolvePath(options.cwd) } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.onTimeout ? { onTimeout: options.onTimeout } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onOutput ? { onOutput: options.onOutput } : {}),
      });
    },
  });

  const environment: ShellEnvironment = {
    cwd: root,
    description:
      `this machine (${process.platform}). Each command runs in a new shell that starts where the last one ended: the directory, exported variables and functions carry over to the next command; variables that were not exported, shell options and traps do not. A command that runs too long can be moved to the background instead of being stopped. Background commands run apart from the shell and keep running when the session ends.` +
      (confine ? ` The file tools work only inside ${root}; a path outside it is refused.` : ""),
    resolve: resolvePath,
    readFile: async (path) => new Uint8Array(await readFile(await checked(path))),
    async writeFile(path, data) {
      const target = await checked(path, true);
      await makeDirectories(dirname(target));
      await writeFile(target, data);
    },
    async stat(path): Promise<FileInfo | undefined> {
      try {
        const info = await stat(await checked(path));
        return { isFile: info.isFile(), isDirectory: info.isDirectory(), size: info.size };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async list(path) {
      return (await readdir(await checked(path))).sort();
    },
    ...commandsOf(shell),
    ownShell() {
      if (this !== environment) return this; // somebody put their own exec around this one: a shell of its own would go around it
      const own = shell.another();
      return { ...environment, ...commandsOf(own), dispose: () => own.dispose() };
    },
    dispose: async () => {
      try {
        await shell.dispose();
      } finally {
        sandbox?.cleanup();
      }
    },
  };
  return environment;
}
