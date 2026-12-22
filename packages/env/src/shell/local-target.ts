// This machine as a target of the shell module: a detached bash per command, files in a directory, signals to a process group.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Machine, MachineStart, Started } from "./contract.ts";
import type { LocalSandbox } from "../sandbox.ts";

/** A process that starts clean has only what the saved state gives it, and the entries of the host whose names no shell can export (`a.b`, `1x`), which no state can hold. */
function withoutIdentifiers(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)));
}

/** What is asked of a process on this machine, synchronously: the status bar of Sakura Code must not wait for it. */
export const localFacts = {
  isAlive(pid: number): boolean {
    if (!(pid > 1)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  groupAlive(pid: number): boolean {
    if (!(pid > 1)) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  startTime(pid: number): string | undefined {
    return localFacts.startTimes([pid]).get(pid);
  },
  /** Of many processes at once. Each question to the system starts a program, so a list asks once and not for every process. */
  startTimes(pids: readonly number[]): Map<number, string> {
    const asked = pids.filter((pid) => pid > 1);
    if (asked.length === 0) return new Map();
    // the text of `lstart` follows the time zone and the language of whoever asks: every session must read the same one
    const { stdout } = spawnSync("ps", ["-o", "pid=,lstart=", "-p", asked.join(",")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
    const found = [...(stdout ?? "").matchAll(/^\s*(\d+)\s+(\S.*?)\s*$/gm)];
    return new Map(found.map(([, pid, started]) => [Number(pid), started as string]));
  },
};

export function createLocalMachine(options?: { sandbox?: LocalSandbox }): Machine {
  const sandbox = options?.sandbox;
  return {
    start({ jobDir, script, command, cwd, clean, meta }: MachineStart): Started {
      mkdirSync(jobDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(jobDir, "script.sh"), script, { mode: 0o600 });
      writeFileSync(join(jobDir, "cmd.sh"), command, { mode: 0o600 });
      const out = openSync(join(jobDir, "out"), "a", 0o600);
      try {
        // its own session: closing the terminal of whoever started it does not reach it; its output is a file, so it does not depend on this process either
        const rawEnv = clean ? withoutIdentifiers(process.env) : process.env;
        const env = sandbox ? sandbox.env(rawEnv) : rawEnv;
        const launched = sandbox ? sandbox.wrap(["/bin/bash", join(jobDir, "script.sh")]) : { command: "/bin/bash", args: [join(jobDir, "script.sh")] };
        const child = spawn(launched.command, launched.args, { cwd, detached: true, stdio: ["ignore", out, out], env });
        const exited = new Promise<{ code: number | null }>((resolve) => {
          child.once("error", () => resolve({ code: null }));
          child.once("exit", (code) => resolve({ code }));
        });
        if (child.pid === undefined) throw Object.assign(new Error(`the command could not be started (is the directory ${cwd} still there?)`), { name: "StartFailed" });
        const pid = child.pid;
        const startTime = localFacts.startTime(pid);
        writeFileSync(join(jobDir, "meta.json"), meta(pid, startTime), { mode: 0o600 });
        return { pid, startTime, exited, release: () => child.unref() };
      } finally {
        closeSync(out);
      }
    },
    async signalGroup(pid, signal) {
      if (!(pid > 1)) return; // never a group that is everything (-1) or ours (0), or init
      try {
        process.kill(-pid, signal === "TERM" ? "SIGTERM" : "SIGKILL");
      } catch {
        // the group is already gone
      }
    },
    isAlive: async (pid) => localFacts.isAlive(pid),
    groupAlive: async (pid) => localFacts.groupAlive(pid),
    startTime: async (pid) => localFacts.startTime(pid),
    async readFrom(path, offset, maxBytes) {
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(path, "r");
      } catch {
        return { bytes: Buffer.alloc(0), size: 0, skipped: false };
      }
      try {
        const { size } = await handle.stat();
        if (size <= offset) return { bytes: Buffer.alloc(0), size, skipped: false };
        const from = Math.max(offset, size - maxBytes);
        const bytes = Buffer.alloc(size - from);
        await handle.read(bytes, 0, bytes.length, from);
        return { bytes, size, skipped: from > offset };
      } finally {
        await handle.close();
      }
    },
    async readText(path) {
      return readFile(path, "utf8").catch(() => undefined);
    },
    async writeText(path, text) {
      await writeFile(`${path}.tmp`, text, { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    },
    async exists(path) {
      return stat(path).then(
        () => true,
        () => false,
      );
    },
    async remove(path) {
      await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
    async listFiles(dir) {
      return (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map((entry) => entry.name);
    },
    async listDirectories(dir) {
      return (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    },
    async ageSeconds(path) {
      return stat(path).then(
        (info) => (Date.now() - info.mtimeMs) / 1000,
        () => 0,
      );
    },
  };
}
