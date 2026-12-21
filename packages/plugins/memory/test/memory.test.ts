import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalEnvironment } from "@sakura/env";
import { createKernel } from "@sakura/kernel";
import type { Environment, Message } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { createFauxClient } from "@sakura/testing";
import { memoryPlugin, projectMemoryKey } from "../src/index.ts";

let root: string;
let memoryDir: string;
let env: Environment;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memory-plugin-"));
  memoryDir = join(root, "mem");
  await mkdir(memoryDir, { recursive: true });
  env = createLocalEnvironment(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const textOf = (message: Message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

async function run(plugin: ReturnType<typeof memoryPlugin>, log = createMemoryLog(), input = "hi") {
  const llm = createFauxClient([{ text: "ok" }, { text: "ok" }, { text: "ok" }]);
  const kernel = createKernel({ llm, env, system: "s", plugins: [plugin], compaction: false });
  const handle = kernel.run(log, input);
  for await (const _event of handle.events) void _event;
  await handle.result;
  return { llm, log };
}

describe("memoryPlugin", () => {
  it("pins MEMORY.md at the start of a conversation with its path and directory", async () => {
    await writeFile(join(memoryDir, "MEMORY.md"), "# Index\n- db.md: migration quirks\n");
    const { llm, log } = await run(memoryPlugin({ dir: memoryDir }));
    const first = llm.requests[0]!.messages[0]!;
    expect(first.role).toBe("user");
    expect(textOf(first)).toContain("# Index\n- db.md: migration quirks");
    expect(textOf(first)).toContain(join(memoryDir, "MEMORY.md"));
    expect(textOf(first)).toContain(memoryDir);
    const pinned = (await log.branch()).filter((entry) => entry.type === "custom_message");
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toMatchObject({ pinned: true, customType: "memory_index" });
  });

  it("does nothing when the directory or index file is missing", async () => {
    const missing = join(root, "does-not-exist");
    const { log } = await run(memoryPlugin({ dir: missing }));
    expect((await log.branch()).some((entry) => entry.type === "custom_message")).toBe(false);
  });

  it("ignores empty or whitespace-only MEMORY.md files", async () => {
    for (const content of ["", "   \n\t\n  "]) {
      await writeFile(join(memoryDir, "MEMORY.md"), content);
      const { log } = await run(memoryPlugin({ dir: memoryDir }));
      expect((await log.branch()).some((entry) => entry.type === "custom_message")).toBe(false);
    }
  });

  it("ignores directories named MEMORY.md and sibling topic files", async () => {
    await mkdir(join(memoryDir, "MEMORY.md"));
    await writeFile(join(memoryDir, "topic.md"), "detail");
    const { log } = await run(memoryPlugin({ dir: memoryDir }));
    expect((await log.branch()).some((entry) => entry.type === "custom_message")).toBe(false);
  });

  it("injects once per conversation even across multiple runs", async () => {
    await writeFile(join(memoryDir, "MEMORY.md"), "remember this");
    const plugin = memoryPlugin({ dir: memoryDir });
    const log = createMemoryLog();
    await run(plugin, log, "first");
    await writeFile(join(memoryDir, "MEMORY.md"), "changed mid-session");
    await run(plugin, log, "second");
    const pinned = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "memory_index");
    expect(pinned).toHaveLength(1);
  });

  it("enforces the default 200-line cap and appends a truncation note", async () => {
    const lines = Array.from({ length: 250 }, (_, index) => `line-${index + 1}`);
    await writeFile(join(memoryDir, "MEMORY.md"), lines.join("\n"));
    const { llm } = await run(memoryPlugin({ dir: memoryDir }));
    const text = textOf(llm.requests[0]!.messages[0]!);
    expect(text).toContain("line-200");
    expect(text).not.toContain("line-201");
    expect(text).toContain("cut after 200 lines");
  });

  it("enforces the byte cap and appends a truncation note", async () => {
    const body = "a".repeat(300);
    await writeFile(join(memoryDir, "MEMORY.md"), body);
    const { llm } = await run(memoryPlugin({ dir: memoryDir, maxBytes: 100 }));
    const text = textOf(llm.requests[0]!.messages[0]!);
    expect(text).toContain("a".repeat(100));
    expect(text).not.toContain("a".repeat(101));
    expect(text).toContain("cut after 100 bytes");
  });

  it("reports both limits when both lines and bytes are exceeded", async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `item-${index + 1}-${"x".repeat(20)}`);
    await writeFile(join(memoryDir, "MEMORY.md"), lines.join("\n"));
    const { llm } = await run(memoryPlugin({ dir: memoryDir, maxLines: 3, maxBytes: 120 }));
    const text = textOf(llm.requests[0]!.messages[0]!);
    expect(text).toContain("item-3-");
    expect(text).not.toContain("item-4-");
    expect(text).toContain("cut after 3 lines and 120 bytes");
  });

  it("supports a custom indexFile name", async () => {
    await writeFile(join(memoryDir, "INDEX.md"), "custom index");
    const { llm } = await run(memoryPlugin({ dir: memoryDir, indexFile: "INDEX.md" }));
    expect(textOf(llm.requests[0]!.messages[0]!)).toContain("custom index");
  });

  it("reloads on demand and after compaction only when the content changed", async () => {
    await writeFile(join(memoryDir, "MEMORY.md"), "v1");
    const plugin = memoryPlugin({ dir: memoryDir });
    const log = createMemoryLog();
    await run(plugin, log, "hello");

    expect(await plugin.reload({ log, env })).toBe(false);

    await writeFile(join(memoryDir, "MEMORY.md"), "v2");
    expect(await plugin.reload({ log, env })).toBe(true);
    expect(await plugin.reload({ log, env })).toBe(false);

    await writeFile(join(memoryDir, "MEMORY.md"), "v3");
    await plugin.afterCompaction?.({ log, env });

    const pinned = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "memory_index");
    expect(pinned).toHaveLength(3);
    const last = pinned.at(-1)!;
    const lastText = last.type === "custom_message" ? last.content.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
    expect(lastText).toContain("replaces all earlier memory index messages");
    expect(lastText).toContain("v3");
  });

  it("does not append a replacement when the file is removed or emptied later", async () => {
    await writeFile(join(memoryDir, "MEMORY.md"), "v1");
    const plugin = memoryPlugin({ dir: memoryDir });
    const log = createMemoryLog();
    await run(plugin, log, "hello");

    await rm(join(memoryDir, "MEMORY.md"));
    expect(await plugin.reload({ log, env })).toBe(false);
    const pinned = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "memory_index");
    expect(pinned).toHaveLength(1);
  });

  it("validates options eagerly", () => {
    expect(() => memoryPlugin({ dir: "" })).toThrow(RangeError);
    expect(() => memoryPlugin({ dir: "   " })).toThrow(RangeError);
    expect(() => memoryPlugin({ dir: memoryDir, indexFile: " " })).toThrow(RangeError);
    expect(() => memoryPlugin({ dir: memoryDir, maxLines: 0 })).toThrow(RangeError);
    expect(() => memoryPlugin({ dir: memoryDir, maxBytes: -1 })).toThrow(RangeError);
    expect(() => memoryPlugin({ dir: memoryDir, maxLines: 1.5 })).toThrow(RangeError);
  });
});

describe("projectMemoryKey", () => {
  it("is deterministic for equivalent paths and avoids collisions between same-named folders", () => {
    const a = projectMemoryKey("/tmp/work/app");
    const aNormalized = projectMemoryKey("/tmp/work/sub/../app");
    const b = projectMemoryKey("/tmp/other/app");
    expect(a).toBe(aNormalized);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^app-[0-9a-f]{12}$/);
  });

  it("sanitizes unusual characters in directory names", () => {
    const key = projectMemoryKey("/tmp/my repo (v2)!");
    expect(key).toMatch(/^my-repo-v2-[0-9a-f]{12}$/);
  });
});

describe("memory consolidation gates and countdown", () => {
  it("reports no_handler when consolidation is not configured", async () => {
    const plugin = memoryPlugin({ dir: memoryDir });
    const result = await plugin.consolidate({ recentSessions: 10 });
    expect(result.ran).toBe(false);
    expect(result.reason).toBe("no_handler");
    expect(result.status.due).toBe(false);
  });

  it("requires both cooldown elapsed AND minSessions for automatic session-based trigger", async () => {
    let clock = 1_000_000;
    const calls: string[] = [];
    const plugin = memoryPlugin({
      dir: memoryDir,
      consolidation: {
        cooldownMs: 10_000,
        minSessions: 5,
        now: () => clock,
        run: ({ reason }) => {
          calls.push(reason);
        },
      },
    });

    // Not enough sessions yet (cooldown is 0 on first run, but sessions < 5)
    const first = await plugin.consolidate({ recentSessions: 4 });
    expect(first.ran).toBe(false);
    expect(first.reason).toBe("not_due");
    expect(first.status.cooldownRemainingMs).toBe(0);

    // Meets both gates -> runs and starts cooldown countdown
    const second = await plugin.consolidate({ recentSessions: 5 });
    expect(second.ran).toBe(true);
    expect(second.reason).toBe("cooldown_and_sessions");
    expect(calls).toEqual(["cooldown_and_sessions"]);

    // Mid-cooldown: even with >= 5 sessions, countdown blocks automatic trigger
    clock += 4_000;
    const mid = await plugin.consolidate({ recentSessions: 8 });
    expect(mid.ran).toBe(false);
    expect(mid.reason).toBe("not_due");
    expect(mid.status.cooldownRemainingMs).toBe(6_000);

    // Cooldown elapsed -> runs again
    clock += 6_000;
    const after = await plugin.consolidate({ recentSessions: 5 });
    expect(after.ran).toBe(true);
    expect(after.reason).toBe("cooldown_and_sessions");
    expect(calls).toEqual(["cooldown_and_sessions", "cooldown_and_sessions"]);
  });

  it("triggers automatically when MEMORY.md exceeds line or byte threshold", async () => {
    const calls: string[] = [];
    const lines = Array.from({ length: 185 }, (_, i) => `entry-${i + 1}`).join("\n");
    await writeFile(join(memoryDir, "MEMORY.md"), lines);
    const plugin = memoryPlugin({
      dir: memoryDir,
      consolidation: {
        lineThreshold: 180,
        minSessions: 99,
        run: ({ reason }) => {
          calls.push(reason);
        },
      },
    });

    const result = await plugin.consolidate({ recentSessions: 0 });
    expect(result.ran).toBe(true);
    expect(result.reason).toBe("index_threshold");
    expect(calls).toEqual(["index_threshold"]);
  });

  it("manual force: true bypasses cooldown and session thresholds through the same entry point", async () => {
    let clock = 1_000_000;
    const calls: string[] = [];
    const plugin = memoryPlugin({
      dir: memoryDir,
      consolidation: {
        cooldownMs: 60_000,
        minSessions: 10,
        now: () => clock,
        run: ({ reason }) => {
          calls.push(reason);
        },
      },
    });

    const forced = await plugin.consolidate({ force: true, recentSessions: 0 });
    expect(forced.ran).toBe(true);
    expect(forced.reason).toBe("manual");
    expect(calls).toEqual(["manual"]);

    clock += 1_000;
    const status = await plugin.consolidationStatus({ recentSessions: 10 });
    expect(status.due).toBe(false);
    expect(status.cooldownRemainingMs).toBe(59_000);
  });

  it("prevents concurrent runs via lockfile, recovers stale locks, and releases lock on failure", async () => {
    const clock = 5_000_000;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let unblock!: () => void;
    const gate = new Promise<void>((r) => {
      unblock = r;
    });

    let runs = 0;
    const plugin = memoryPlugin({
      dir: memoryDir,
      consolidation: {
        lockTimeoutMs: 5_000,
        now: () => clock,
        run: async () => {
          runs++;
          if (runs === 1) {
            releaseFirst();
            await gate;
          }
        },
      },
    });

    const p1 = plugin.consolidate({ force: true });
    await firstStarted;
    const concurrent = await plugin.consolidate({ force: true });
    expect(concurrent.ran).toBe(false);
    expect(concurrent.reason).toBe("locked");
    unblock();
    expect((await p1).ran).toBe(true);

    // Simulate a stale lock left by a crashed runner
    await writeFile(join(memoryDir, ".consolidate.lock"), `${clock - 10_000}\n`);
    const recovered = await plugin.consolidate({ force: true });
    expect(recovered.ran).toBe(true);

    // Lock is released even if the runner throws
    const failing = memoryPlugin({
      dir: memoryDir,
      consolidation: {
        now: () => clock,
        run: async () => {
          throw new Error("boom");
        },
      },
    });
    await expect(failing.consolidate({ force: true })).rejects.toThrow("boom");
    expect((await failing.consolidationStatus()).locked).toBe(false);
  });
});

describe("the memory of a project", () => {
  it("is one memory whichever way the project was reached: a linked path gives the key of the real one", async () => {
    const real = join(root, "project");
    await mkdir(real);
    await symlink(real, join(root, "link"));
    expect(projectMemoryKey(join(root, "link"))).toBe(projectMemoryKey(real));
    expect(projectMemoryKey(join(root, "link", "made-later")), "a path not made yet: resolved through its parent, so the key stays when it is made").toBe(projectMemoryKey(join(real, "made-later")));
    expect(projectMemoryKey(join(root, "link"), { links: "kept" }), "the key an older version used").not.toBe(projectMemoryKey(real));
    expect(projectMemoryKey(join(root, "not-there-yet"))).toMatch(/^not-there-yet-[0-9a-f]{12}$/);
  });
});
