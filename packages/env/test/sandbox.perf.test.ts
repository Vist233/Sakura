// Speed of the OS sandbox: what a command pays for running inside it (macOS Seatbelt, Linux bwrap), and what building its rules costs. Budgets are about ten times
// what a quiet machine measured, so that only a change that makes something an order of magnitude worse fails. Real processes. `npm run test:perf`.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalEnvironment, isLocalSandboxAvailable } from "../src/index.ts";
import { buildBwrapArgs, buildSeatbeltProfile, readOnlyPaths } from "../src/sandbox.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sandbox-perf-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** What was measured, shown when PERF_REPORT=1 (to set a budget from data). */
const report = (text: string): void => {
  if (process.env.PERF_REPORT) console.log(`PERF ${text}`);
};
const percentile = (values: number[], p: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] as number;

async function medianOf(sandbox: boolean, count: number): Promise<{ median: number; p95: number }> {
  const env = createLocalEnvironment(dir, sandbox ? { sandbox: true } : {});
  try {
    await env.exec("true", { timeoutMs: 15_000 }); // the first one prepares the directory
    const times: number[] = [];
    for (let i = 0; i < count; i++) {
      const started = performance.now();
      const result = await env.exec(`echo ${i}`, { timeoutMs: 15_000 });
      times.push(performance.now() - started);
      expect(result.output).toBe(`${i}\n`);
    }
    return { median: percentile(times, 0.5), p95: percentile(times, 0.95) };
  } finally {
    await env.dispose();
  }
}

describe("speed of the OS sandbox", () => {
  it.skipIf(!isLocalSandboxAvailable())("a short command inside the sandbox costs little more than outside it", async () => {
    execFileSync("git", ["init", "-q", dir]); // the read-only .git is part of the rules every command carries
    const plain = await medianOf(false, 30);
    const boxed = await medianOf(true, 30);
    report(
      `short command: plain median ${plain.median.toFixed(1)} ms (95th ${plain.p95.toFixed(1)}), sandboxed median ${boxed.median.toFixed(1)} ms (95th ${boxed.p95.toFixed(1)}), extra ${(boxed.median - plain.median).toFixed(1)} ms`,
    );
    expect(boxed.median, `sandboxed median ${boxed.median.toFixed(0)} ms`).toBeLessThan(150);
    expect(boxed.p95, `sandboxed 95th ${boxed.p95.toFixed(0)} ms`).toBeLessThan(600);
    expect(boxed.median - plain.median, "extra cost of the sandbox per command, ms").toBeLessThan(100);
  });

  it("preparing one command (wrap: the Seatbelt profile is built once, the bwrap arguments for every command) costs a small part of a command", () => {
    execFileSync("git", ["init", "-q", dir]);
    const times: Record<string, number> = {};
    for (const platform of ["darwin", "linux"] as const) {
      const writable = [dir, join(dir, "jobs"), join(dir, "tmp")];
      const denied = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".sakura", ".config/gh", ".config/gcloud", ".npmrc", ".netrc", ".pypirc"].map((name) => join(dir, "home", name));
      const profile = buildSeatbeltProfile({ writableDirs: writable, deniedReadPaths: denied, allowNetwork: false, readOnlyPaths: readOnlyPaths(dir) });
      const started = performance.now();
      for (let i = 0; i < 200; i++) {
        if (platform === "darwin") void ["-p", profile, "/bin/sh", "-c", "true"];
        else buildBwrapArgs(["/bin/sh", "-c", "true"], { writableDirs: writable, deniedReadPaths: denied, tmpDir: join(dir, "tmp"), allowNetwork: false, readOnlyPaths: readOnlyPaths(dir) });
      }
      times[platform] = (performance.now() - started) / 200;
    }
    report(`preparing one command: macOS ${times.darwin!.toFixed(3)} ms, Linux ${times.linux!.toFixed(3)} ms (default paths)`);
    expect(times.linux!, "ms to prepare one command on Linux").toBeLessThan(10);
  });
});
