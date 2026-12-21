// Stress of the consolidation lock with real processes: 100 at once for 60 seconds (SAKURA_SOAK=1; the release tier), each running real
// consolidations through the real lock and the real atomic write, reading MEMORY.md, and now and then dying with a lock or a claim left.
// Rules checked on every step by the workers: never two runs inside, MEMORY.md never read half written; at the end: the lock is not stuck
// (a last run gets it), and work was done (runs, takeovers of dead locks and claims). Without SAKURA_SOAK: 10 processes for 3 seconds.
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { memoryPlugin } from "../src/index.ts";

const LONG = process.env.SAKURA_SOAK === "1";
const PROCESSES = LONG ? 100 : 10;
const SECONDS = LONG ? 60 : 3;
const worker = fileURLToPath(new URL("./support/lock-worker.ts", import.meta.url));

it(`one run at a time and MEMORY.md never half written: ${PROCESSES} processes for ${SECONDS} s, with runs that die`, { timeout: (SECONDS + 120) * 1000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-lock-stress-"));
  try {
    const until = Date.now() + SECONDS * 1000;
    const outputs = await Promise.all(
      Array.from(
        { length: PROCESSES },
        (_, id) =>
          new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            const child = spawn(process.execPath, [worker, dir, String(id), String(until)], { stdio: ["ignore", "pipe", "pipe"] });
            let out = "";
            let err = "";
            child.stdout.on("data", (chunk) => (out += chunk));
            child.stderr.on("data", (chunk) => (err += chunk));
            child.on("close", (code) => resolve({ code, out, err }));
          }),
      ),
    );
    const violations = outputs.flatMap(({ out }) => out.split("\n").filter((line) => line.startsWith("VIOLATION")));
    const failed = outputs.filter(({ code }) => code !== 0).map(({ err }) => err.slice(0, 500));
    const totals = { runs: 0, locked: 0, reads: 0, deadLocks: 0, deadClaims: 0 };
    for (const { out } of outputs) {
      const last = out.trim().split("\n").at(-1);
      if (!last?.startsWith("{")) continue;
      const one = JSON.parse(last) as typeof totals;
      for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += one[key];
    }
    if (process.env.PERF_REPORT || LONG) console.log(`lock stress: ${PROCESSES} processes, ${SECONDS} s: ${JSON.stringify(totals)}`);
    expect(failed, "every process ran to its end").toEqual([]);
    expect(violations.slice(0, 10), `${violations.length} violations`).toEqual([]);
    expect(totals.runs, "runs got the lock").toBeGreaterThan(PROCESSES);
    expect(totals.deadLocks, "runs died holding the lock and were taken over").toBeGreaterThan(0);
    expect(totals.deadClaims, "runs died while breaking a dead lock, and their claims were broken").toBeGreaterThan(0);
    // not stuck: once everyone has stopped, a last run gets the lock (a dead lock left at the end is taken over; it is old)
    const last = await memoryPlugin({ dir, consolidation: { lockTimeoutMs: 30_000, run: async () => {} } }).consolidate({ force: true });
    expect(last.ran, "a last run after the storm gets the lock").toBe(true);
    // no lock and no half-made file is left; a claim may be, of a breaker that died after another one had already broken that lock: it
    // names a lock that is gone (bodies are unique), so it blocks nothing; at most one per such death
    const left = (await readdir(dir)).filter((name) => name.includes("lock"));
    expect(
      left.filter((name) => !name.includes(".break-")),
      `left: ${left.join(", ")}`,
    ).toEqual([]);
    expect(left.length, "claims left by breakers that died").toBeLessThanOrEqual(totals.deadClaims);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
