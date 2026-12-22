import { mkdtemp, rm } from "node:fs/promises";
import { createRemoteEnvironment, RemoteConnectionError } from "./remote.ts";
import type { RemoteRunner } from "./remote.ts";
import { runProgram } from "./process-run.ts";

export interface SshOptions {
  /** What to connect to: a name from ~/.ssh/config, or user@host. Authentication, keys and host keys are whatever ssh is set up to do. */
  host: string;
  port?: number;
  identityFile?: string;
  /** Extra ssh options, written as `-o Name=value` (ProxyJump, StrictHostKeyChecking, ...). */
  options?: Record<string, string>;
  /** Seconds to wait for a connection to be made (default 15). */
  connectTimeoutSec?: number;
  /** The ssh program to run (default "ssh"). */
  ssh?: string;
  /**
   * How many calls may be going over the connection at once (default 8): the starts, the looks at whether a command has ended, the reads of its output. A server accepts only so many sessions on one connection (sshd's
   * MaxSessions is 10 unless changed) and refuses the rest, so the others wait here for a free place. Every call is short: the commands run apart on the other machine.
   */
  maxSessions?: number;
  /** Where the directory for the connection's socket is made (default /tmp: socket paths have a short length limit, so it must be a short path). */
  controlDir?: string;
}

export interface SshConnection {
  /** Runs a command on the remote machine over the connection. Rejects with RemoteConnectionError when ssh could not reach it. */
  run: RemoteRunner;
  /** The directory on this machine that holds the socket of the connection (for diagnostics and tests). */
  readonly socketDirectory: string;
  /** Hangs up and removes what was made on this machine. Safe to call more than once. */
  close(): Promise<void>;
}

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** How long a command waits for a free place before it is given up with an error. */
const SESSION_WAIT_MS = 60_000;

/** A fixed number of places, handed out in the order they were asked for. `take` resolves with the function that gives the place back. */
function createPlaces(count: number) {
  let free = count;
  const waiting: Array<{ grant(): void }> = [];
  const giveBack = () => {
    const next = waiting.shift();
    if (next) next.grant();
    else free++;
  };
  const release = () => {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      giveBack();
    };
  };
  return {
    take(waitMs: number, tooLong: () => Error): Promise<() => void> {
      if (free > 0) {
        free--;
        return Promise.resolve(release());
      }
      return new Promise((resolve, reject) => {
        const entry = {
          grant: () => {
            clearTimeout(timer);
            resolve(release());
          },
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(entry), 1);
          reject(tooLong());
        }, waitMs);
        waiting.push(entry);
      });
    },
  };
}

/** How often an idle connection is touched, so that it is not given up by ControlPersist while the session is still there (the master is meant to live as long as we do). */
const KEEP_ALIVE_MS = 4 * 60_000;

/**
 * Opens one connection to the machine and runs every command over it. The first ssh logs in (once) and stays in the background; each later ssh finds it
 * through a socket in a directory of ours and only starts a new process on the other side, so a command costs milliseconds and not a login. If the
 * connection dies it is NOT made again: commands are run with ControlMaster=no and ProxyCommand=false, so an ssh that finds no live master has nowhere to
 * go and fails at once (by default, ssh_config(5) says, a client that cannot use the socket makes a connection of its own, silently and with a new login).
 * The result is a RemoteConnectionError that tells the caller to stop and report it.
 */
export async function connectSsh(options: SshOptions): Promise<SshConnection> {
  const program = options.ssh ?? "ssh";
  // sockets have a short length limit (104 characters on macOS), so the directory is under /tmp and the name is a hash
  const directory = await mkdtemp(`${options.controlDir ?? "/tmp"}/sk-ssh-`);
  const control = `${directory}/%C`;
  const common = [
    "-o",
    `ControlPath=${control}`,
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${options.connectTimeoutSec ?? 15}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    ...(options.port !== undefined ? ["-p", String(options.port)] : []),
    ...(options.identityFile !== undefined ? ["-i", options.identityFile] : []),
    ...Object.entries(options.options ?? {}).flatMap(([name, value]) => ["-o", `${name}=${value}`]),
  ];
  let closed = false;

  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    // log in now, so a wrong host or key shows up here and not in the middle of a task
    const opened = await runProgram(program, [...common, "-o", "ControlMaster=yes", "-o", "ControlPersist=10m", "-N", options.host], {});
    if (opened.exitCode !== 0) throw new RemoteConnectionError(`could not connect to ${options.host}: ${opened.stderr.trim() || `ssh exited with ${opened.exitCode}`}`);
  } catch (error) {
    await cleanup();
    throw error;
  }

  /** Arguments for one command: through the master or nowhere. Ours come first because with ssh the first value of an option wins over later ones. */
  const throughMaster = (remote: string) => ["-o", "ControlMaster=no", "-o", "ProxyCommand=false", ...common, options.host, remote];
  const TELL_THE_USER = "Stop here and tell the user that the connection was lost.";
  const goneBecause = (detail: string) => new RemoteConnectionError(`the connection to ${options.host} is gone and is not made again by itself: ${detail || "ssh exited with code 255"}`);
  const remoteCommand = (command: string, cwd: string | undefined) => `${cwd !== undefined ? `cd ${quote(cwd)} && ` : ""}bash -c ${quote(command)}`;
  // Every call over the connection is short (the commands run apart on the other machine), so one pool of places is enough.
  const maxSessions = Math.max(2, options.maxSessions ?? 8);
  const places = createPlaces(maxSessions);
  const waitForPlace = (places: ReturnType<typeof createPlaces>, limit: number) =>
    places.take(
      SESSION_WAIT_MS,
      () =>
        new RemoteConnectionError(
          `too many commands are running at once over the connection to ${options.host} (at most ${limit}); none ended within ${SESSION_WAIT_MS / 1000} seconds. Wait a moment, then try again.`,
        ),
    );

  const run: RemoteRunner = async (command, runOptions) => {
    if (closed) throw new RemoteConnectionError("the connection was closed");
    const giveBack = await waitForPlace(places, maxSessions);
    try {
      const result = await runProgram(program, throughMaster(remoteCommand(command, runOptions.cwd)), { timeoutMs: runOptions.timeoutMs, signal: runOptions.signal });
      // ssh itself exits with 255 when it could not reach the machine; a command that exits with 255 on its own is taken for that too
      if (result.exitCode === 255 && !result.timedOut && !runOptions.signal?.aborted) {
        throw new RemoteConnectionError(`${goneBecause(result.stderr.trim()).message}. The command may or may not have run. ${TELL_THE_USER}`);
      }
      return { exitCode: result.exitCode, output: result.output, timedOut: result.timedOut };
    } finally {
      giveBack();
    }
  };

  const keepAlive = setInterval(() => void run("true", {}).catch(() => undefined), KEEP_ALIVE_MS);
  keepAlive.unref();

  return {
    run,
    socketDirectory: directory,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      await runProgram(program, [...common, "-O", "exit", options.host], {}).catch(() => undefined);
      await cleanup();
    },
  };
}

/** What the model is told about where its tools run, over ssh. */
export function describeSsh(host: string, cwd: string): string {
  return (
    `a remote machine (${host}), not the computer that runs you. Each command runs in a new shell on that machine that starts where the last one ended (the first in ${cwd}): the directory, exported variables and functions carry over to the next command; variables that were not exported do not. ` +
    "A command that runs too long can be moved to the background instead of being stopped. Commands in the background run apart on the remote machine and keep running when the session ends. " +
    "The connection can be slow or drop, and a command can fail for reasons that have nothing to do with it, so results are not guaranteed to be repeatable. " +
    "If a tool says the connection failed, the command may or may not have run: look at the current state (list the files, read the output file) before you repeat anything that changes something. " +
    "A lost connection is not made again by itself: when a tool says it was lost, stop and tell the user. " +
    "Files are on the remote machine."
  );
}

/**
 * An environment whose tools run on another machine over ssh. Close it (or dispose of the agent) to hang up. `workDir` is where the files of the commands are
 * kept there (default: a directory of this user in /tmp).
 */
export async function createSshEnvironment(options: SshOptions & { cwd: string; workDir?: string }) {
  const connection = await connectSsh(options);
  let workDir = options.workDir;
  if (workDir === undefined) {
    // a server has more than one user, and the directory must be the user's own: with one name for all, only the first of them could run commands
    const uid = await connection.run("id -u", {}).catch(async (error: unknown) => {
      await connection.close();
      throw error;
    });
    workDir = `/tmp/.sakura-remote-${uid.output.trim().replace(/[^A-Za-z0-9]/g, "") || "user"}`;
  }
  return createRemoteEnvironment({
    cwd: options.cwd,
    run: connection.run,
    close: connection.close,
    description: describeSsh(options.host, options.cwd),
    workDir,
  });
}
