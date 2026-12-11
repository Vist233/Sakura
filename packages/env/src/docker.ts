import type { Environment } from "@sakura/kernel";
import { runProgram } from "./process-run.ts";
import { createRemoteEnvironment, RemoteConnectionError } from "./remote.ts";
import type { RemoteRunner } from "./remote.ts";

export interface DockerOptions {
  /** A running container (name or id). */
  container: string;
  /** The directory in the container where commands start. */
  cwd: string;
  /** The docker program (default "docker"). */
  docker?: string;
  /** Where the scripts and logs of background commands are kept in the container. */
  workDir?: string;
}

/** What the model is told about where its tools run, in a container. */
export function describeDocker(container: string, cwd: string): string {
  return (
    `a container (${container}), not the computer that runs you. Each command runs in a new shell that starts where the last one ended (the first in ${cwd}): the directory, exported variables and functions carry over to the next command; variables that were not exported do not. ` +
    "A command that runs too long can be moved to the background instead of being stopped. Commands in the background run apart and keep running when the session ends, as long as the container does; a container that stops ends them. " +
    "Files are in the container. If a tool says the container could not be reached, it may have stopped: stop and tell the user."
  );
}

const DOCKER_FAILED = 125; // docker's own code for "the daemon could not do it", as opposed to the command's code

/** An environment whose tools run in a container, through `docker exec`. Dispose of it to stop the commands it is waiting for (the container is left as it is, and so are the commands in the background). */
export function createDockerEnvironment(options: DockerOptions): Environment {
  const program = options.docker ?? "docker";
  const lost = (detail: string) => new RemoteConnectionError(`the container ${options.container} could not be reached: ${detail || "docker exec failed"}. The command may or may not have run.`);
  const execArgs = (flags: string[], cwd: string | undefined, command: string[]) => ["exec", ...flags, ...(cwd !== undefined ? ["-w", cwd] : []), options.container, ...command];

  const run: RemoteRunner = async (command, runOptions) => {
    const result = await runProgram(program, execArgs([], runOptions.cwd, ["bash", "-c", command]), { timeoutMs: runOptions.timeoutMs, signal: runOptions.signal });
    // docker exits with 125 when the daemon could not do it, but with 1 for a container that is not running: its own words say so
    const daemonSaid = /Error response from daemon: .*(is not running|No such container|is restarting|is paused)|Cannot connect to the Docker daemon/.test(`${result.stderr}${result.output}`);
    if ((result.exitCode === DOCKER_FAILED || daemonSaid) && !result.timedOut && !runOptions.signal?.aborted) throw lost((result.stderr || result.output).trim());
    return { exitCode: result.exitCode, output: result.output, timedOut: result.timedOut };
  };
  return createRemoteEnvironment({
    cwd: options.cwd,
    run,
    description: describeDocker(options.container, options.cwd),
    ...(options.workDir !== undefined ? { workDir: options.workDir } : {}),
  });
}
