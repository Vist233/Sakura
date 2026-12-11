// Shared by the tests of the shell module: a seeded random generator, a generator of scripts that use only what every reference carries, and a stand-in runner.
import { spawn } from "node:child_process";
import { createShell as createLocalShell } from "../../src/shell/index.ts";
import { createRemoteMachine } from "../../src/shell/remote-machine.ts";
import { createShell as createShellOver } from "../../src/shell/run.ts";
import type { Shell } from "../../src/shell/run.ts";
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Values that break careless quoting. */
export const ODD_VALUES = ["plain", "two words", "it's", 'say "hi"', "$HOME", "back\\slash", "line1\nline2", "", "tab\there", "`tick`", "a;b&c|d", "*", "~", "ünï", "x".repeat(3000)];
export const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** A script of commands that use only what every reference carries. */
export function generate(next: () => number, steps: number): string[] {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const names = ["V1", "V2", "V3"];
  const commands: string[] = [];
  for (let i = 0; i < steps; i++) {
    const kind = Math.floor(next() * 10);
    if (kind === 0) commands.push(`cd ${pick(["d0", "d1", "d2", "d0/inner", ".", "d0/inner/.."])}`);
    else if (kind <= 2) commands.push(`export ${pick(names)}=${quote(pick(ODD_VALUES))}`);
    else if (kind === 3) commands.push(`unset ${pick(names)}`);
    else if (kind === 4) commands.push(`${pick(["f1", "f2"])}() { echo "${pick(["a", "b"])}:$1:$V1"; }`);
    else if (kind === 5) commands.push(`${pick(["f1", "f2"])} arg`);
    else if (kind === 6) commands.push(`echo "[$V1][$V2][$V3]"`);
    else if (kind === 7) commands.push(`basename "$PWD"; echo $?`);
    else if (kind === 8) commands.push(pick(["true", "false", "(exit 4)", "echo out; echo err >&2; false"]));
    else commands.push(`mkdir -p d0/inner d1 d2; ls | sort | tr '\\n' ' '`);
  }
  return commands;
}

/** A runner that runs the command with bash on this machine, as a container or an ssh host would run it on theirs (the stand-in of the tests). */
export function localRunner(): import("../../src/remote-types.ts").RemoteRunner {
  return (command, options) =>
    new Promise((resolve) => {
      const child = spawn("/bin/bash", ["-c", command], { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let timedOut = false;
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("error", (error) => resolve({ exitCode: null, output: String(error), timedOut: false })); // a runner whose directory is gone says so, and does not throw
      child.on("close", (code) => resolve({ exitCode: code, output, timedOut }));
      options.signal?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
      if (options.timeoutMs !== undefined)
        setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, options.timeoutMs).unref();
    });
}

/** The two machines the tests run on: this one, and a stand-in for a remote one (commands are run through a runner, as a container or an ssh host would). */
export const MACHINES = ["local", "remote"] as const;
export type MachineKind = (typeof MACHINES)[number];

export function makeShell(kind: MachineKind, options: { cwd: string; jobsDir: string; killGraceMs?: number; outputCapBytes?: number }): Shell {
  if (kind === "local") return createLocalShell(options);
  return createShellOver({ ...options, machine: createRemoteMachine(localRunner(), options.cwd) });
}
