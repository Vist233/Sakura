// When the process that started the commands ends, however it ends: a command it is waiting for (in the foreground) is stopped, and a command in the background is left running.
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./fixtures/background.mts", import.meta.url));
const alive = (marker: string) =>
  spawnSync("pgrep", ["-f", `sleep ${marker}`])
    .stdout.toString()
    .trim() !== "";
/** The signal is sent before the host ends; the system may need a moment to end the command (longer on a busy machine). */
async function gone(marker: string): Promise<boolean> {
  for (let i = 0; i < 100 && alive(marker); i++) await new Promise((done) => setTimeout(done, 20));
  return !alive(marker);
}
const markers: string[] = [];
const unique = () => {
  const marker = String(40000 + Math.floor(Math.random() * 20000));
  markers.push(marker);
  return marker;
};
afterEach(() => {
  for (const marker of markers.splice(0)) spawnSync("pkill", ["-f", `sleep ${marker}`]); // only if a test failed and left one behind
});

/** Runs the fixture, waits until it says it started; `result` settles when the process has ended (it may end at once). */
async function start(what: string, marker: string, kind: "foreground" | "background" = "foreground", path = process.env.PATH) {
  const child = spawn(process.execPath, [script, what, marker, kind], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PATH: path } });
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  await new Promise<void>((resolve) => child.stdout.on("data", (chunk) => String(chunk).includes("started") && resolve()));
  await new Promise((done) => setTimeout(done, 200)); // the shell has started the sleep
  return { child, result };
}

describe("a command in the foreground when the host process ends", () => {
  it("process.exit stops a command that is still running", async () => {
    const marker = unique();
    const { result } = await start("exit", marker);
    expect((await result).code).toBe(0);
    expect(await gone(marker)).toBe(true);
  });

  it("an uncaught error stops it too", async () => {
    const marker = unique();
    const { result } = await start("throw", marker);
    expect((await result).code).not.toBe(0);
    expect(await gone(marker)).toBe(true);
  });

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`${signal} stops the command and still ends the host process by that signal`, async () => {
      const marker = unique();
      const { child, result } = await start("wait", marker);
      expect(alive(marker)).toBe(true);
      child.kill(signal);
      expect((await result).signal).toBe(signal);
      expect(await gone(marker)).toBe(true);
    });
  }
});

// Between the start of the first command and the note of it the host asks the system for its start time. A signal in that moment ended the host at once and left the
// command running (seen on a busy machine). Here that moment lasts a second.
it("a signal in the moment the first command is being started stops that command too", async () => {
  const bin = await mkdtemp(join(tmpdir(), "slow-ps-"));
  await writeFile(join(bin, "ps"), '#!/bin/sh\nsleep 1\nexec /bin/ps "$@"\n', { mode: 0o755 });
  const marker = unique();
  const { child, result } = await start("wait", marker, "foreground", `${bin}:${process.env.PATH}`);
  for (let i = 0; i < 50 && !alive(marker); i++) await new Promise((done) => setTimeout(done, 10));
  expect(alive(marker)).toBe(true);
  child.kill("SIGTERM");
  expect((await result).signal).toBe("SIGTERM");
  expect(await gone(marker)).toBe(true);
  await rm(bin, { recursive: true, force: true });
}, 20_000);

describe("a command in the background when the host process ends", () => {
  it("is left running, however the host ends", async () => {
    for (const what of ["exit", "throw"]) {
      const marker = unique();
      await (await start(what, marker, "background")).result;
      expect(alive(marker)).toBe(true);
    }
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      const marker = unique();
      const { child, result } = await start("wait", marker, "background");
      child.kill(signal);
      expect((await result).signal).toBe(signal);
      expect(alive(marker)).toBe(true);
    }
  });
});
