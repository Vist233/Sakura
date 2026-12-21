// The lock of a consolidation run under contention: many runs (other sessions, other processes) reach it at once. Taking the lock is a
// compare-and-swap (create only if absent); so is breaking a stale one. Nothing is ever removed after a separate check, which is how two
// runs once held it together (formal/MemoryLock-race*.cfg). Real files, real concurrency; rounds repeat because the order is the OS's.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryPlugin } from "../src/index.ts";

const ROUNDS = 30;
const RUNNERS = 8;

async function contend(prepare: (dir: string) => Promise<void>): Promise<{ most: number; runs: number; left: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "memory-lock-race-"));
  try {
    await prepare(dir);
    let inFlight = 0;
    let most = 0;
    let runs = 0;
    const run = async () => {
      inFlight++;
      runs++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
    };
    const plugins = Array.from({ length: RUNNERS }, () => memoryPlugin({ dir, consolidation: { run, lockTimeoutMs: 60_000, now: () => 10_000_000 } }));
    // started a few microtasks apart, so that some find the lock held, some find it just released, some find it stale
    await Promise.all(
      plugins.map(async (plugin, i) => {
        for (let k = 0; k < i; k++) await Promise.resolve();
        await plugin.consolidate({ force: true });
      }),
    );
    return { most, runs, left: (await readdir(dir)).filter((name) => name.includes("lock")) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("the consolidation lock under contention", () => {
  it("one run at a time when many break the same stale lock of a run that died, and the stale lock is broken once", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { most, runs, left } = await contend((dir) => writeFile(join(dir, ".consolidate.lock"), "1\n"));
      expect(most, `round ${round}: runs holding the lock at once`).toBe(1);
      expect(runs).toBeGreaterThanOrEqual(1);
      expect(left, "no lock and no claim is left behind").toEqual([]);
    }
  });

  it("one run at a time when the lock is released between a run's failed create and its look at the lock (no stale lock, no crash)", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { most, left } = await contend(async () => {});
      expect(most, `round ${round}: runs holding the lock at once`).toBe(1);
      expect(left).toEqual([]);
    }
  });

  it("a claim left by a run that died while breaking a stale lock is itself broken: the lock is never stuck for good", async () => {
    const { runs, left } = await contend(async (dir) => {
      await writeFile(join(dir, ".consolidate.lock"), "1\n");
      const seen = (await import("node:crypto")).createHash("sha256").update("1\n").digest("hex").slice(0, 16);
      await writeFile(join(dir, `.consolidate.lock.break-${seen}`), "2 dead\n");
    });
    expect(runs).toBeGreaterThanOrEqual(1);
    expect(left).toEqual([]);
  });

  it("a run releases only its own lock: one that lost its lock to a takeover leaves the new holder's lock alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memory-lock-own-"));
    try {
      const lock = join(dir, ".consolidate.lock");
      let clock = 10_000_000;
      const slow = memoryPlugin({
        dir,
        consolidation: {
          lockTimeoutMs: 1_000,
          now: () => clock,
          run: async () => {
            clock += 5_000; // slower than the lock's time: another run takes the lock over
            await writeFile(lock, `${clock} the-next-holder\n`);
          },
        },
      });
      await slow.consolidate({ force: true });
      expect(await readdir(dir)).toContain(".consolidate.lock");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a run is stopped at half its lock's time: it cannot still be writing when its lock may be taken over", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memory-lock-bound-"));
    try {
      const plugin = memoryPlugin({
        dir,
        consolidation: {
          lockTimeoutMs: 400,
          run: ({ signal }) =>
            new Promise((_resolve, reject) => {
              const guard = setTimeout(() => reject(new Error("still running at the lock's time")), 400);
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(guard);
                  reject(new Error("stopped"));
                },
                { once: true },
              );
            }),
        },
      });
      const outcome = await plugin.consolidate({ force: true }).then(
        () => "finished",
        (error: Error) => error.message,
      );
      expect(outcome).toBe("stopped");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
