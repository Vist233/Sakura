// The exact gates of the consolidation of the memory: when it is due (by size, by time and sessions), what the defaults are, when a lock has expired, and that a run leaves no lock.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryPlugin } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "consolidation-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOUR = 3_600_000;
const make = (options: Record<string, unknown> = {}, clock = { now: 1_000_000_000_000 }) => {
  const runs: string[] = [];
  const plugin = memoryPlugin({ dir, consolidation: { run: async ({ reason }: { reason: string }) => void runs.push(reason), now: () => clock.now, ...options } as never });
  return { plugin, runs, clock };
};
const index = (lines: number, bytesEach = 1) => writeFile(join(dir, "MEMORY.md"), Array.from({ length: lines }, () => "x".repeat(bytesEach)).join("\n"));

describe("when the memory is due by its size", () => {
  it("by default more than 180 lines are due, 180 are not (split lines: n lines of text are n lines)", async () => {
    await index(180);
    expect((await make().plugin.consolidationStatus()).due).toBe(false);
    await index(181);
    const status = await make().plugin.consolidationStatus();
    expect(status).toMatchObject({ due: true, reason: "index_threshold", indexLines: 181 });
  });
  it("by default more than 20 KB are due, exactly 20 KB are not", async () => {
    await writeFile(join(dir, "MEMORY.md"), "x".repeat(20 * 1024));
    expect((await make().plugin.consolidationStatus()).due).toBe(false);
    await writeFile(join(dir, "MEMORY.md"), "x".repeat(20 * 1024 + 1));
    expect(await make().plugin.consolidationStatus()).toMatchObject({ due: true, reason: "index_threshold" });
  });
  it("the thresholds can be given, and are exact too", async () => {
    await index(10);
    expect((await make({ lineThreshold: 10 }).plugin.consolidationStatus()).due).toBe(false);
    expect((await make({ lineThreshold: 9 }).plugin.consolidationStatus()).due).toBe(true);
    await writeFile(join(dir, "MEMORY.md"), "x".repeat(100));
    expect((await make({ byteThreshold: 100 }).plugin.consolidationStatus()).due).toBe(false);
    expect((await make({ byteThreshold: 99 }).plugin.consolidationStatus()).due).toBe(true);
  });
});

describe("when it is due by time and sessions", () => {
  it("by default 5 sessions are needed, and 24 hours after the last one", async () => {
    const { plugin, clock } = make();
    expect(await plugin.consolidationStatus({ recentSessions: 4 })).toMatchObject({ due: false, reason: "not_due" });
    expect(await plugin.consolidationStatus({ recentSessions: 5 })).toMatchObject({ due: true, reason: "cooldown_and_sessions" });
    await plugin.consolidate({ recentSessions: 5 }); // writes the time of this one
    clock.now += 24 * HOUR - 1;
    expect(await plugin.consolidationStatus({ recentSessions: 9 })).toMatchObject({ due: false, cooldownRemainingMs: 1 });
    clock.now += 1;
    expect(await plugin.consolidationStatus({ recentSessions: 9 })).toMatchObject({ due: true, cooldownRemainingMs: 0 });
  });
  it("without a handler nothing is ever due, and the reason says so", async () => {
    expect(await memoryPlugin({ dir }).consolidationStatus({ recentSessions: 99 })).toMatchObject({ due: false, reason: "no_handler" });
  });
});

describe("the lock of a run", () => {
  it("a run leaves no lock behind, also when the handler fails (the next run must not wait for it to expire)", async () => {
    const { plugin } = make();
    await plugin.consolidate({ force: true });
    expect((await readdir(dir)).filter((name) => name.includes("lock"))).toEqual([]);
    const failing = memoryPlugin({
      dir,
      consolidation: {
        run: async () => {
          throw new Error("handler failed");
        },
      } as never,
    });
    await expect(failing.consolidate({ force: true })).rejects.toThrow("handler failed");
    expect((await readdir(dir)).filter((name) => name.includes("lock"))).toEqual([]);
  });

  it("a lock that is younger than 10 minutes is held (locked, nothing runs), one that is older is taken over", async () => {
    const { clock } = make();
    // make a lock by hand, written with the time now: it is held
    await writeFile(join(dir, ".consolidate.lock"), `${clock.now}\n`);
    const held = await make({}, clock).plugin.consolidate({ force: true });
    expect(held).toMatchObject({ ran: false, reason: "locked" });
    clock.now += 10 * 60 * 1000;
    const taken = await make({}, clock).plugin.consolidate({ force: true });
    expect(taken.ran).toBe(true);
  });
});

describe("the status that a person or a program reads", () => {
  it("a lock that is held says so everywhere: not due, locked, and the reason", async () => {
    const { plugin, clock } = make();
    await writeFile(join(dir, ".consolidate.lock"), `${clock.now}\n`);
    expect(await plugin.consolidationStatus({ recentSessions: 99 })).toMatchObject({ due: false, locked: true, reason: "locked" });
    const result = await plugin.consolidate({ force: true });
    expect(result).toMatchObject({ ran: false, reason: "locked", status: { due: false, locked: true, reason: "locked" } });
  });

  it("a lock whose time is zero or not a number is judged by the time of the file (a fresh file is held), not as a lock from the year 1970", async () => {
    const real = Date.now();
    for (const body of ["0\n", "not a time\n", ""]) {
      await writeFile(join(dir, ".consolidate.lock"), body);
      const status = await memoryPlugin({ dir, consolidation: { run: async () => undefined, now: () => real } }).consolidationStatus();
      expect(status.locked, JSON.stringify(body)).toBe(true);
    }
  });

  it("after a run the status carries the time of that run and the number of sessions that was given", async () => {
    const { plugin, clock } = make();
    const result = await plugin.consolidate({ force: true, recentSessions: 7 });
    expect(result.status).toMatchObject({ recentSessions: 7, lastConsolidatedAt: clock.now, locked: false });
  });
});

describe("what is read of the memory", () => {
  it("a message of the memory is pinned (it survives compaction), and a custom message of another kind is not taken for it", async () => {
    const { createMemoryLog } = await import("@sakura/session");
    const { createLocalEnvironment } = await import("@sakura/env");
    await writeFile(join(dir, "MEMORY.md"), "remember this");
    const log = createMemoryLog();
    await log.append({ type: "custom_message", customType: "something_else", pinned: true, content: [{ type: "text", text: "other" }] });
    await memoryPlugin({ dir }).prepare?.({ log, env: createLocalEnvironment(dir) });
    const injected = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "memory_index");
    expect(injected.length).toBe(1);
    expect(injected[0]).toMatchObject({ pinned: true });
  });

  it("by default 25 KB of the index are read: exactly 25 KB whole, one byte more is cut", async () => {
    const { createMemoryLog } = await import("@sakura/session");
    const { createLocalEnvironment } = await import("@sakura/env");
    const readWith = async (bytes: number) => {
      await writeFile(join(dir, "MEMORY.md"), "a".repeat(bytes));
      const log = createMemoryLog();
      await memoryPlugin({ dir }).prepare?.({ log, env: createLocalEnvironment(dir) });
      const entry = (await log.branch()).find((candidate) => candidate.type === "custom_message");
      return entry?.type === "custom_message" ? entry.content.map((part) => (part.type === "text" ? part.text : "")).join("") : "";
    };
    expect(await readWith(25 * 1024)).not.toContain("cut after");
    expect(await readWith(25 * 1024 + 1)).toContain("cut after 25600 bytes");
  });
});

describe("the key of a project", () => {
  it("a long folder name is cut to 32 characters before the hash, and anything but letters, digits and . _ - becomes a dash", async () => {
    const { projectMemoryKey } = await import("../src/index.ts");
    const key = projectMemoryKey(`/work/${"a".repeat(40)}`);
    expect(key).toMatch(/^a{32}-[0-9a-f]{12}$/);
    expect(projectMemoryKey("/work/my project (new)")).toMatch(/^my-project-new-[0-9a-f]{12}$/);
  });
});

describe("a reload of the memory after a change", () => {
  it("adds a new pinned message that replaces the earlier one", async () => {
    const { createMemoryLog } = await import("@sakura/session");
    const { createLocalEnvironment } = await import("@sakura/env");
    const log = createMemoryLog();
    const plugin = memoryPlugin({ dir });
    const env = createLocalEnvironment(dir);
    await writeFile(join(dir, "MEMORY.md"), "first");
    await plugin.prepare?.({ log, env });
    await writeFile(join(dir, "MEMORY.md"), "second");
    expect(await plugin.reload({ log, env })).toBe(true);
    const injected = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "memory_index");
    expect(injected.length).toBe(2);
    expect(injected.every((entry) => entry.type === "custom_message" && entry.pinned === true)).toBe(true);
    expect(await plugin.reload({ log, env })).toBe(false);
  });
});
