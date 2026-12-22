// The error paths of the local environment: a command that cannot start, a signal that is already set, a path that is not a directory.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalEnvironment } from "../src/index.ts";
import type { Environment } from "@sakura/kernel";

let dir: string;
let env: Environment;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "local-gaps-"));
  env = createLocalEnvironment(dir);
});
afterEach(async () => {
  await env.dispose();
  await rm(dir, { recursive: true, force: true });
});

describe("local environment: failures", () => {
  it("a command whose directory does not exist fails and says why, and is not run", async () => {
    const result = await env.exec("echo hi", { cwd: "missing-directory" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("No such file or directory");
    expect(result.output).not.toMatch(/^hi$/m); // the command did not run (its output would be a line of its own)
  });

  it("a signal that is already aborted stops the command at once", async () => {
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const result = await env.exec("sleep 20", { signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.exitCode).not.toBe(0);
  });

  it("stopping a command that has already finished does nothing and does not throw", async () => {
    const handle = env.spawn("true", {});
    await handle.wait();
    expect(handle.finished).toBe(true);
    expect(() => handle.kill()).not.toThrow();
  });

  it("asking about a path below a file is an error, not 'does not exist'", async () => {
    await writeFile(join(dir, "plain.txt"), "x");
    await expect(env.stat("plain.txt/inside")).rejects.toThrow(/ENOTDIR/);
  });

  it("a path that does not exist is reported as undefined", async () => {
    expect(await env.stat("nothing-here")).toBeUndefined();
  });

  it("listing a directory that does not exist is an error", async () => {
    await expect(env.list("nothing-here")).rejects.toThrow(/ENOENT/);
  });

  it("a timeout stops the command and says so", async () => {
    const result = await env.exec("sleep 20", { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });
});

describe("local environment: the directories a file needs", () => {
  it("are made, also when many files want the same new ones at once", async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => env.writeFile(`a/b/c/d/${i}.txt`, String(i))));
    expect(await env.list("a/b/c/d")).toHaveLength(30);
    expect(await readFile(join(dir, "a/b/c/d/7.txt"), "utf8")).toBe("7");
  });

  it("are not made below or in place of a file: that is an error", async () => {
    await writeFile(join(dir, "plain.txt"), "x");
    await expect(env.writeFile("plain.txt/new.txt", "y")).rejects.toThrow(/EEXIST|ENOTDIR/);
    await expect(env.writeFile("plain.txt/sub/new.txt", "y")).rejects.toThrow(/ENOTDIR/);
  });

  // a model once wrote to /proc/001/work/...: the recursive mkdir of Node never came back from there. In a process of its own, because nothing can stop it.
  it("a place where none can be made is an error, not a wait without end", () => {
    const code = `import { createLocalEnvironment } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
      createLocalEnvironment("/").writeFile("/proc/001/work/x.txt", "x").then(() => console.log("written"), (error) => console.log("refused " + error.code));`;
    const { stdout, signal } = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
    expect([signal, stdout]).toEqual([null, expect.stringMatching(/^refused E/)]);
  }, 20_000);
});
