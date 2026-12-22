import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Environment, FileInfo } from "@sakura/kernel";
import { createRemoteMachine } from "./shell/remote-machine.ts";
import { createShell } from "./shell/run.ts";
import type { ShellEnvironment } from "./own-shell.ts";
import type { RemoteRunner } from "./remote-types.ts";

export { RemoteConnectionError } from "./remote-types.ts";
export type { RemoteRunner } from "./remote-types.ts";

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
const CHUNK = 48_000;

/**
 * An environment on another machine (a container, say) reached only through `run`: a way to run one shell command there and get its output back. Files are read
 * and written with base64 over the shell. Commands are run by the same module as on this machine (src/shell): each one a process of its own there, started where
 * the last one ended, with its output and its end in files; a command that passes its limit can move to the background; commands in the background are left
 * running when the environment is disposed.
 */
export function createRemoteEnvironment(options: {
  cwd: string;
  run: RemoteRunner;
  /** Called once when the environment is disposed, after its commands were stopped: close the connection the runner uses. */
  close?: () => Promise<void>;
  /** What the model is told about where its tools run (see Environment.description). */
  description?: string;
  /** Where the scripts, output and records of commands are kept on the other machine, and where a background command's output file is. Default /tmp/.sakura-remote, so the working directory is left as the task has it. It must be the user's own: give another one where several users share the machine. */
  workDir?: string;
}): ShellEnvironment {
  const root = posix.resolve("/", options.cwd);
  const workDir = posix.resolve("/", options.workDir ?? "/tmp/.sakura-remote");
  const { run } = options;
  const resolvePath = (path: string): string => (path.startsWith("/") ? posix.normalize(path) : posix.resolve(root, path));

  async function must(command: string): Promise<string> {
    const result = await run(command, { cwd: root });
    if (result.exitCode !== 0) throw new Error(result.output.trim() || `command failed with exit code ${result.exitCode}`);
    return result.output;
  }

  const shell = createShell({ cwd: root, jobsDir: workDir, machine: createRemoteMachine(run, root) });
  let disposed = false;
  const commandsOf = (on: typeof shell): Pick<Environment, "exec" | "spawn"> => ({
    spawn: (command, spawnOptions) =>
      on.spawn(command, { ...(spawnOptions.cwd !== undefined ? { cwd: resolvePath(spawnOptions.cwd) } : {}), ...(spawnOptions.signal ? { signal: spawnOptions.signal } : {}) }),
    exec: (command, execOptions) =>
      on.exec(command, {
        ...(execOptions.cwd ? { cwd: resolvePath(execOptions.cwd) } : {}),
        ...(execOptions.timeoutMs !== undefined ? { timeoutMs: execOptions.timeoutMs } : {}),
        ...(execOptions.onTimeout ? { onTimeout: execOptions.onTimeout } : {}),
        ...(execOptions.signal ? { signal: execOptions.signal } : {}),
        ...(execOptions.onOutput ? { onOutput: execOptions.onOutput } : {}),
      }),
  });
  const environment: ShellEnvironment = {
    cwd: root,
    ...(options.description !== undefined ? { description: options.description } : {}),
    resolve: resolvePath,
    async readFile(path) {
      const output = await must(`set -o pipefail; base64 < ${quote(resolvePath(path))} | tr -d '\\n'`);
      return new Uint8Array(Buffer.from(output.trim(), "base64"));
    },
    async writeFile(path, data) {
      const target = resolvePath(path);
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
      const temp = `${target}.af-${randomBytes(4).toString("hex")}`;
      await must(`mkdir -p ${quote(posix.dirname(target))} && : > ${quote(temp)}`);
      const encoded = bytes.toString("base64");
      for (let offset = 0; offset < encoded.length; offset += CHUNK) {
        await must(`printf %s ${quote(encoded.slice(offset, offset + CHUNK))} >> ${quote(temp)}`);
      }
      await must(`base64 -d < ${quote(temp)} > ${quote(target)} && rm -f ${quote(temp)}`);
    },
    async stat(path): Promise<FileInfo | undefined> {
      const p = quote(resolvePath(path));
      const output = (await must(`if [ -d ${p} ]; then echo dir 0; elif [ -f ${p} ]; then echo file $(wc -c < ${p}); else echo none 0; fi`)).trim();
      const [kind, size] = output.split(/\s+/);
      if (kind === "none") return undefined;
      return { isFile: kind === "file", isDirectory: kind === "dir", size: Number(size) || 0 };
    },
    async list(path) {
      const output = await must(`ls -A1 ${quote(resolvePath(path))}`);
      return output.split("\n").filter(Boolean).sort();
    },
    ...commandsOf(shell),
    ownShell() {
      if (this !== environment) return this; // somebody put their own exec around this one: a shell of its own would go around it
      const own = shell.another();
      return { ...environment, ...commandsOf(own), dispose: () => own.dispose() };
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await shell.dispose(); // what the session waits for is stopped; commands in the background are left running there
      } finally {
        await options.close?.(); // the connection is closed whatever happened to the commands
      }
    },
  };
  return environment;
}
