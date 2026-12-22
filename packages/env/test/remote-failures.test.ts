// What the remote environment does when the other side misbehaves (found by the second review of the docker and ssh stage, 2026-12-11): a poll that fails once, a read
// that fails once, a container that stops, a machine without a tool, a dispose after a loss. Kind of test: simulated world (a runner on this machine with failures).
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDockerEnvironment, createRemoteEnvironment, RemoteConnectionError } from "../src/index.ts";
import type { RemoteRunner } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rf-"));
});
afterEach(async () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs on this machine; `prefix` is shell text put in front of every command (a function that hides a tool), `fail` decides which calls fail like a lost connection. */
function runner(options: { prefix?: string; fail?: (call: number, command: string) => boolean } = {}): { run: RemoteRunner; commands: string[] } {
  const commands: string[] = [];
  const run: RemoteRunner = (command, runOptions) => {
    commands.push(command);
    if (options.fail?.(commands.length, command)) return Promise.reject(new RemoteConnectionError("Broken pipe"));
    return new Promise((resolve) => {
      const child = spawn("/bin/bash", ["-c", `${options.prefix ?? ""}${command}`], { cwd: runOptions.cwd ?? dir, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("error", (error) => resolve({ exitCode: null, output: String(error), timedOut: false }));
      child.on("close", (code) => resolve({ exitCode: code, output, timedOut: false }));
    });
  };
  return { run, commands };
}
const make = (run: RemoteRunner, extra: Record<string, unknown> = {}) => createRemoteEnvironment({ cwd: dir, run, workDir: join(dir, "work"), ...extra });

describe("a call to the other machine that fails once", () => {
  it("a poll for the end of a command that fails ends the call with the loss, and leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    let polls = 0;
    const { run } = runner({ fail: (_call, command) => command.includes("S:running") && ++polls === 2 });
    const env = make(run);
    const started = Date.now();
    const error = await env.exec("sleep 3; echo done", {}).catch((caught) => caught);
    await sleep(200);
    process.removeListener("unhandledRejection", listener);
    expect(error).toBeInstanceOf(RemoteConnectionError);
    expect(Date.now() - started).toBeLessThan(3000); // not when the command ends, and not never
    expect(unhandled).toEqual([]);
    await env.dispose();
  });

  it("dispose after such a loss still ends, stops what it should and calls close once", async () => {
    let closed = 0;
    let polls = 0;
    const { run } = runner({ fail: (_call, command) => command.includes("S:running") && ++polls === 1 });
    const env = make(run, { close: async () => void closed++ });
    await env.exec("sleep 2", {}).catch(() => undefined);
    await expect(env.dispose()).resolves.toBeUndefined();
    expect(closed).toBe(1);
  });

  it("a read of the output that fails once does not break the command: a later read works and the whole output comes back", async () => {
    let reads = 0;
    // a read alone: on a busy machine a read and a look at whether the command runs go in one call, and a look that fails is the loss of the connection
    const { run } = runner({ fail: (_call, command) => command.includes('echo "SIZE') && !command.includes("S:running") && ++reads === 2 });
    const env = make(run);
    const result = await env.exec("for i in 1 2 3 4 5 6; do echo line$i; sleep 0.4; done", {});
    expect(result.output).toBe("line1\nline2\nline3\nline4\nline5\nline6\n");
    expect(reads).toBeGreaterThan(1); // one did fail
    await env.dispose();
  });

  it("a command is read a few times a second, not ten: over a connection every read is a round trip", async () => {
    const { run, commands } = runner();
    const env = make(run);
    await env.exec("sleep 2", {});
    expect(commands.length).toBeLessThan(30);
    await env.dispose();
  });
});

describe("a machine that cannot do what the module needs", () => {
  it("without base64 the command is not started and the reason is said", async () => {
    const { run } = runner({ prefix: 'base64() { echo "base64: not found" >&2; return 127; }; ' });
    const env = make(run);
    const result = await env.exec("echo hi", {});
    expect(result.exitCode).toBeNull();
    expect(result.output).toContain("could not be started");
    expect(result.output).toContain("base64");
    await env.dispose();
  });

  it("without setsid, python3 and perl the command is not started (it could not be stopped by its group) and the reason is said", async () => {
    const { run } = runner({ prefix: 'command() { if [ "$1" = -v ]; then case "$2" in setsid|python3|perl) return 1;; esac; fi; builtin command "$@"; }; ' });
    const env = make(run);
    const result = await env.exec("echo hi", {});
    expect(result.exitCode).toBeNull();
    expect(result.output).toContain("could not be started");
    expect(result.output).toContain("session");
    await env.dispose();
  });
});

describe("docker: a container that stops", () => {
  const fake = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
  it("while a command runs, the call ends with a lost connection instead of polling forever (docker exits with 1, not 125, for a container that is not running)", async () => {
    await chmod(fake, 0o755);
    delete process.env.FAKE_DOCKER_DOWN;
    const env = createDockerEnvironment({ container: "c1", cwd: dir, docker: fake, workDir: join(dir, "work") });
    const pending = env.exec("sleep 30", {}).catch((caught) => caught);
    await sleep(700);
    process.env.FAKE_DOCKER_DOWN = "1";
    try {
      const error = await Promise.race([pending, sleep(8000).then(() => "still waiting")]);
      expect(error).toBeInstanceOf(RemoteConnectionError);
    } finally {
      delete process.env.FAKE_DOCKER_DOWN;
      await env.dispose().catch(() => undefined);
    }
  }, 30_000);
});
