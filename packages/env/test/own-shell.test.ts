// A second shell on the same machine, here and over a runner (as for docker and ssh): apart in state and time, the same in files and limits, and gone with the first.
import { spawn } from "node:child_process";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalEnvironment, createRemoteEnvironment, OutsideDirectoryError } from "../src/index.ts";
import { RemoteConnectionError } from "../src/index.ts";
import type { RemoteRunner, ShellEnvironment } from "../src/index.ts";

let dir: string;
let jobs: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "own-shell-")));
  jobs = await mkdtemp(join(tmpdir(), "own-jobs-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(jobs, { recursive: true, force: true });
});

const run: RemoteRunner = (command, { cwd, signal }) =>
  new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", command], { cwd, ...(signal ? { signal } : {}) });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ exitCode, output, timedOut: false }));
  });

const kinds: Array<[string, () => ShellEnvironment]> = [
  ["this machine", () => createLocalEnvironment(dir, { jobsDir: jobs })],
  ["a machine behind a runner", () => createRemoteEnvironment({ cwd: dir, run, workDir: jobs })],
];

describe.each(kinds)("a shell of its own on %s", (_name, make) => {
  it("does not wait for the first one, and keeps its own directory and variables", async () => {
    const env = make();
    const own = env.ownShell();
    const waiting = env.exec("for i in $(seq 1 100); do [ -e go ] && echo met && break; sleep 0.05; done", {});
    await own.exec("touch go; mkdir -p sub; cd sub; export WHO=second", {});
    expect((await waiting).output).toContain("met");
    expect((await own.exec('echo "$WHO $(basename "$PWD")"', {})).output).toContain("second sub");
    expect((await env.exec('echo "[$WHO] $PWD"', {})).output.trim()).toBe(`[] ${dir}`);
    await env.dispose();
  });

  it("closing it leaves the first one working; closing the first one ends it and leaves no state behind", async () => {
    const env = make();
    const [one, two] = [env.ownShell(), env.ownShell()];
    await one.exec("export A=1", {});
    await one.dispose();
    expect((await env.exec("echo still", {})).output).toContain("still");
    await two.exec("export B=1", {});
    const started = Date.now();
    const long = two.exec("sleep 20", {}).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await env.dispose();
    await long;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect((await two.exec("echo no", {})).exitCode).toBeNull(); // not run
    expect((await readdir(jobs)).filter((name) => name.startsWith("state-"))).toEqual([]);
  });
});

it("closing stops the first shell's command and the connection also when a second shell cannot be cleaned up", async () => {
  let lost = false;
  let closed = false;
  const env = createRemoteEnvironment({
    cwd: dir,
    workDir: jobs,
    run: (command, options) => (lost && command.includes("rm -") && command.includes("state-") ? Promise.reject(new RemoteConnectionError("lost")) : run(command, options)),
    close: async () => {
      closed = true;
    },
  });
  await env.ownShell().exec("export A=1", {});
  const long = env.exec("sleep 3; touch survived", {}).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 700));
  lost = true;
  await env.dispose();
  await long;
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect(closed).toBe(true);
  expect(await readdir(dir)).not.toContain("survived");
}, 20_000);

describe("what stays the same", () => {
  it.each(kinds)("an environment somebody wrapped is not gone around (%s)", async (_name, make) => {
    const env = make();
    const seen: string[] = [];
    const wrapped: ShellEnvironment = { ...env, exec: (command, options) => (seen.push(command), env.exec(command, options)) };
    await wrapped.ownShell().exec("echo hi", {});
    expect(seen).toEqual(["echo hi"]);
    await env.dispose();
  });

  it("the files stay confined", async () => {
    const env = createLocalEnvironment(dir, { jobsDir: jobs, confine: true });
    await expect(env.ownShell().readFile("/etc/hosts")).rejects.toThrow(OutsideDirectoryError);
    await env.dispose();
  });
});
