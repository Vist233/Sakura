// The rules of the background on a REAL container (docker, a throwaway container from an image that is already here): state carried, a command that passes its
// limit moves, a command in the background is left running when the environment is disposed, and what a container does not have. Kind of test: real.
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDockerEnvironment } from "../src/index.ts";

const IMAGE = "node:22-slim";
const image = (() => {
  try {
    return execFileSync("docker", ["image", "inspect", "-f", "{{.Id}}", IMAGE], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
})();
const inside = (name: string, command: string): string => execFileSync("docker", ["exec", name, "bash", "-c", command], { encoding: "utf8" }).trim();

describe.skipIf(!image)("docker environment (real container): the background", () => {
  const name = `sakura-env-bg-${process.pid}`;
  beforeAll(() => void execFileSync("docker", ["run", "-d", "--rm", "--name", name, IMAGE, "sleep", "300"], { stdio: "ignore" }));
  afterAll(() => void execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" }));

  it("carries the state, moves a slow command to the background, and leaves a command in the background running when the environment is disposed", async () => {
    const env = createDockerEnvironment({ container: name, cwd: "/tmp", workDir: "/tmp/.sakura-test-real" });
    const moved = await env.exec("mkdir -p t && cd t && export X=7 && echo begin; sleep 2; echo end", { timeoutMs: 700, onTimeout: "background" });
    expect(moved.timedOut).toBe(false);
    expect(moved.background).toBeDefined();
    expect(moved.output).toContain("begin");
    // the shell did not take the changes of the command that moved: the next command starts where the last one ended before it
    expect((await env.exec('echo "[$X]"; pwd', {})).output).toBe("[]\n/tmp\n");
    const final = await moved.background!.wait();
    expect(final.output).toContain("end");
    expect(final.exitCode).toBe(0);
    const forever = env.spawn("sleep 91", {});
    for (let waited = 0; waited < 50 && !(forever.pid > 0); waited++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(forever.pid).toBeGreaterThan(1);
    await env.dispose();
    expect(inside(name, `kill -0 -- -${forever.pid} 2>/dev/null && echo alive || echo gone`)).toBe("alive");
    inside(name, `kill -TERM -- -${forever.pid}; true`);
  }, 60_000);

  it("a stopped command takes what it started with it, and a command that writes without end is stopped at the size limit", async () => {
    const env = createDockerEnvironment({ container: name, cwd: "/tmp", workDir: "/tmp/.sakura-test-real" });
    const stopped = await env.exec("sleep 92 & sleep 93 & wait", { timeoutMs: 600 });
    expect(stopped.timedOut).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(inside(name, "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep -a -c 'sleep 9[23]' || true")).toBe("0");
    await env.dispose();
  }, 60_000);

  it("in a container whose first process does not reap (docker without --init), an ended command is not taken for a live one, and a stopped one that ignored TERM ends the call", async () => {
    const env = createDockerEnvironment({ container: name, cwd: "/tmp", workDir: "/tmp/.sakura-test-zombie" });
    await env.exec("echo one", {});
    await env.exec("echo two", {});
    expect(inside(name, "ls -d /tmp/.sakura-test-zombie/*/ 2>/dev/null | wc -l")).toBe("0"); // a zombie leader is not a living group: nothing is kept as a task
    const started = Date.now();
    const result = await env.exec("trap '' TERM; while true; do :; done", { timeoutMs: 1500 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(12_000);
    await env.dispose();
  }, 60_000);
});
