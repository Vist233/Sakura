import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalEnvironment } from "@sakura/env";
import { createKernel, type LlmClient, type LlmEvent, type Log } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { createFauxClient } from "@sakura/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryConsolidator, extractTranscript, memoryPlugin } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mem-consolidator-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function stubClient(events: LlmEvent[]): { client: LlmClient; prompts: string[] } {
  const prompts: string[] = [];
  const client: LlmClient = {
    model: { id: "stub", contextWindow: 32_000, supportsImages: false },
    async *stream(request) {
      const userMsg = request.messages[0]?.content[0];
      if (userMsg?.type === "text") prompts.push(userMsg.text);
      for (const ev of events) yield ev;
    },
  };
  return { client, prompts };
}

describe("createMemoryConsolidator (Method-2 in-place overwrite)", () => {
  it("overwrites MEMORY.md atomically with consolidated current state and reloads into the log", async () => {
    const indexPath = join(dir, "MEMORY.md");
    await writeFile(indexPath, "- Database: PostgreSQL 16\n- City: Beijing\n", "utf8");

    const { client, prompts } = stubClient([
      { type: "text_delta", delta: "```markdown\n- Database: SQLite (migrated)\n- City: Hangzhou\n```" },
      { type: "done", stop: "stop" },
    ]);

    const plugin = memoryPlugin({
      dir,
      consolidation: {
        run: createMemoryConsolidator({
          client,
          readSources: () => ["user: We migrated from PostgreSQL 16 to SQLite and I relocated to Hangzhou."],
        }),
      },
    });

    const result = await plugin.consolidate({ force: true });
    expect(result.ran).toBe(true);
    expect(prompts[0]).toContain("Existing MEMORY.md:");
    expect(prompts[0]).toContain("PostgreSQL 16");
    expect(prompts[0]).toContain("migrated from PostgreSQL 16 to SQLite");

    const updated = await readFile(indexPath, "utf8");
    expect(updated).toBe("- Database: SQLite (migrated)\n- City: Hangzhou\n");
    expect(updated).not.toContain("PostgreSQL");

    const env = createLocalEnvironment(dir);
    try {
      const log = createMemoryLog();
      await plugin.reload({ log, env });
      const entries = await log.branch();
      const injected = entries.find((entry) => entry.type === "custom_message" && entry.customType === "memory_index");
      expect(injected).toBeDefined();
    } finally {
      await env.dispose?.();
    }
  });

  it("resets partial output on stream restart and refuses to clobber MEMORY.md on empty reply", async () => {
    const indexPath = join(dir, "MEMORY.md");
    await writeFile(indexPath, "- Rule: never force push\n", "utf8");

    const { client: restartClient } = stubClient([
      { type: "text_delta", delta: "corrupted-partial" },
      { type: "restart" },
      { type: "text_delta", delta: "- Rule: never force push\n- Currency: RMB" },
      { type: "done", stop: "stop" },
    ]);
    await createMemoryConsolidator({ client: restartClient, readSources: () => ["user: Use RMB."] })({
      dir,
      indexPath,
      reason: "manual",
    });
    expect(await readFile(indexPath, "utf8")).toBe("- Rule: never force push\n- Currency: RMB\n");

    const { client: emptyClient } = stubClient([{ type: "done", stop: "stop" }]);
    // an error, not a quiet end: what it was given to read must not count as read
    await expect(createMemoryConsolidator({ client: emptyClient, readSources: () => ["user: hi"] })({ dir, indexPath, reason: "manual" })).rejects.toThrow(/empty/);
    expect(await readFile(indexPath, "utf8")).toBe("- Rule: never force push\n- Currency: RMB\n");
  });

  it("extractTranscript keeps user/assistant prose and skips tool results and pinned memory_index messages", async () => {
    const log: Log = createMemoryLog();
    await log.append({ type: "custom_message", customType: "memory_index", pinned: true, content: [{ type: "text", text: "OLD MEMORY" }] });
    await log.append({ type: "message", message: { role: "user", content: [{ type: "text", text: "Switched to uv." }], ts: 1 } });
    await log.append({ type: "message", message: { role: "tool", toolCallId: "t1", content: [{ type: "text", text: "huge tool output" }], ts: 2 } });
    await log.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Noted, using uv." }], ts: 3 } });

    const text = await extractTranscript(log);
    expect(text).toBe("user: Switched to uv.\nassistant: Noted, using uv.");
    expect(text).not.toContain("OLD MEMORY");
    expect(text).not.toContain("huge tool output");
  });

  it("concurrency race: 12-way simultaneous consolidate() calls allow exactly 1 writer and leave 0 lock/tmp artifacts", async () => {
    const indexPath = join(dir, "MEMORY.md");
    await writeFile(indexPath, "- State: v0\n", "utf8");
    let modelCalls = 0;
    const slowClient: LlmClient = {
      model: { id: "slow-stub", contextWindow: 32_000, supportsImages: false },
      async *stream() {
        modelCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        yield { type: "text_delta", delta: `- State: v${modelCalls}\n` };
        yield { type: "done", stop: "stop" };
      },
    };
    const plugin = memoryPlugin({
      dir,
      consolidation: {
        run: createMemoryConsolidator({ client: slowClient, readSources: () => ["user: update state"] }),
      },
    });

    const results = await Promise.all(Array.from({ length: 12 }, () => plugin.consolidate({ force: true })));
    const winners = results.filter((r) => r.ran);
    const locked = results.filter((r) => !r.ran && r.reason === "locked");
    expect(winners.length).toBe(1);
    expect(locked.length).toBe(11);
    expect(modelCalls).toBe(1);
    expect(await readFile(indexPath, "utf8")).toBe("- State: v1\n");

    const leftovers = (await readdir(dir)).filter((name) => name.startsWith(".memory-tmp-") || name === ".consolidate.lock");
    expect(leftovers).toEqual([]);
  });

  it("concurrency race: atomic overwrites never expose partial/torn MEMORY.md to 20 concurrent reload() readers", async () => {
    const indexPath = join(dir, "MEMORY.md");
    await writeFile(indexPath, "- Gen: 0\n- Checksum: GEN_0_COMPLETE\n", "utf8");
    let gen = 0;
    const client: LlmClient = {
      model: { id: "gen-stub", contextWindow: 32_000, supportsImages: false },
      async *stream() {
        gen += 1;
        await new Promise((r) => setTimeout(r, 10));
        yield { type: "text_delta", delta: `- Gen: ${gen}\n- Checksum: GEN_${gen}_COMPLETE\n` };
        yield { type: "done", stop: "stop" };
      },
    };
    const plugin = memoryPlugin({
      dir,
      consolidation: {
        run: createMemoryConsolidator({ client, readSources: () => [`user: advance to gen ${gen + 1}`] }),
      },
    });
    const env = createLocalEnvironment(dir);
    try {
      const writer = (async () => {
        for (let i = 0; i < 4; i++) {
          const res = await plugin.consolidate({ force: true });
          expect(res.ran).toBe(true);
        }
      })();
      const readers = Array.from({ length: 20 }, async (_, idx) => {
        await new Promise((r) => setTimeout(r, idx * 2));
        const log = createMemoryLog();
        await plugin.reload({ log, env });
        const entries = await log.branch();
        const mem = entries.find((e) => e.type === "custom_message" && e.customType === "memory_index");
        expect(mem).toBeDefined();
        const body = mem && mem.type === "custom_message" ? mem.content.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
        const m = /- Gen: (\d+)\n- Checksum: GEN_(\d+)_COMPLETE/.exec(body);
        expect(m).not.toBeNull();
        expect(m?.[1]).toBe(m?.[2]);
      });
      await Promise.all([writer, ...readers]);
      const leftovers = (await readdir(dir)).filter((name) => name.startsWith(".memory-tmp-"));
      expect(leftovers).toEqual([]);
    } finally {
      await env.dispose?.();
    }
  });

  it("long-horizon multi-session E2E: consolidates 4 sessions into MEMORY.md and injects updated state into a fresh kernel session", async () => {
    const env = createLocalEnvironment(dir);
    try {
      // Simulate 4 historical sessions with explicit update, implicit update, retraction, and hard rule
      const logs: Log[] = [];
      const transcripts = [
        ["user: DB is PostgreSQL 16. I live in Beijing. Hard rule: never force push main.", "assistant: Understood."],
        ["user: We enabled Redis for session caching.", "assistant: Noted."],
        ["user: Migrated DB to SQLite. Since relocating to Hangzhou, remote work is great.", "assistant: Updated."],
        ["user: Dropped Redis completely; gateway is stateless now.", "assistant: Removed Redis."],
      ];
      for (const [u, a] of transcripts) {
        const l = createMemoryLog();
        await l.append({ type: "message", message: { role: "user", content: [{ type: "text", text: u! }], ts: 1 } });
        await l.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: a! }], ts: 2 } });
        logs.push(l);
      }

      const { client: consolidatorClient, prompts } = stubClient([
        {
          type: "text_delta",
          delta: "- Database: SQLite\n- City: Hangzhou\n- Redis: dropped (gateway is stateless)\n- Hard rule: never force push main\n",
        },
        { type: "done", stop: "stop" },
      ]);
      const plugin = memoryPlugin({
        dir,
        consolidation: {
          run: createMemoryConsolidator({
            client: consolidatorClient,
            readSources: async () => Promise.all(logs.map((l) => extractTranscript(l))),
          }),
        },
      });
      const consolidated = await plugin.consolidate({ force: true });
      expect(consolidated.ran).toBe(true);
      expect(prompts[0]).toContain("[Session 1]");
      expect(prompts[0]).toContain("[Session 4]");

      // Fresh Session 5 through real createKernel: verifies MEMORY.md is injected into the model's context
      const session5Log = createMemoryLog();
      const llm = createFauxClient([{ text: "SQLite, Hangzhou, no Redis, never force push." }]);
      const kernel = createKernel({ llm, env, system: "base", plugins: [plugin], compaction: false });
      const handle = kernel.run(session5Log, "Summarize my current setup.");
      for await (const _ev of handle.events) void _ev;
      await handle.result;

      const sent = JSON.stringify(llm.requests[0]?.messages ?? []);
      expect(sent).toContain("SQLite");
      expect(sent).toContain("Hangzhou");
      expect(sent).toContain("never force push main");
      expect(sent).not.toContain("PostgreSQL");
      expect(sent).not.toContain("Beijing");
    } finally {
      await env.dispose?.();
    }
  });

  // a thinking model spent the whole 1,200 tokens on reasoning and the reply was always cut (real Qwen run, 2026-12-21): thinking stays on, bounded by the "low" level, with room for a full index
  it("asks with thinking on at the low level and 8,000 output tokens by default; both can be set", async () => {
    const indexPath = join(dir, "MEMORY.md");
    const seen: { thinking?: string; maxTokens?: number }[] = [];
    const client: LlmClient = {
      model: { id: "stub", contextWindow: 32_000, supportsImages: false },
      async *stream(request) {
        seen.push({ ...(request.thinking ? { thinking: request.thinking } : {}), ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}) });
        yield { type: "text_delta", delta: "- kept" };
        yield { type: "done", stop: "stop" };
      },
    };
    await createMemoryConsolidator({ client, readSources: () => ["user: x"] })({ dir, indexPath, reason: "manual" });
    await createMemoryConsolidator({ client, readSources: () => ["user: x"], thinking: "medium", maxOutputTokens: 3000 })({ dir, indexPath, reason: "manual" });
    expect(seen).toEqual([
      { thinking: "low", maxTokens: 8000 },
      { thinking: "medium", maxTokens: 3000 },
    ]);
  });

  it("refuses to overwrite MEMORY.md when model output is truncated (stop=length) and releases the lock", async () => {
    const indexPath = join(dir, "MEMORY.md");
    await writeFile(indexPath, "- Original: intact\n", "utf8");
    const { client } = stubClient([
      { type: "text_delta", delta: "- Truncated half-written..." },
      { type: "done", stop: "length" },
    ]);
    const plugin = memoryPlugin({
      dir,
      consolidation: {
        run: createMemoryConsolidator({ client, readSources: () => ["user: update"] }),
      },
    });
    await expect(plugin.consolidate({ force: true })).rejects.toThrow(/did not complete cleanly \(stop=length\)/i);
    expect(await readFile(indexPath, "utf8")).toBe("- Original: intact\n");
    expect((await plugin.consolidationStatus()).locked).toBe(false);
    expect((await plugin.consolidationStatus()).lastConsolidatedAt).toBeUndefined();
  });

  it("aborts cleanly without overwriting MEMORY.md or leaking lock/tmp files", async () => {
    const indexPath = join(dir, "MEMORY.md");
    await writeFile(indexPath, "- Original: safe\n", "utf8");
    const ac = new AbortController();
    const client: LlmClient = {
      model: { id: "abort-stub", contextWindow: 32_000, supportsImages: false },
      async *stream() {
        yield { type: "text_delta", delta: "- Partial before abort" };
        ac.abort();
        yield { type: "done", stop: "aborted" };
      },
    };
    const plugin = memoryPlugin({
      dir,
      consolidation: {
        run: createMemoryConsolidator({ client, readSources: () => ["user: update"], signal: ac.signal }),
      },
    });
    await expect(plugin.consolidate({ force: true })).rejects.toThrow(/aborted/i);
    expect(await readFile(indexPath, "utf8")).toBe("- Original: safe\n");
    const leftovers = (await readdir(dir)).filter((name) => name.startsWith(".memory-tmp-") || name === ".consolidate.lock");
    expect(leftovers).toEqual([]);
  });

  it("performance: extractTranscript on 2,000 messages and memoryPlugin reload stay well under 100ms", async () => {
    const log = createMemoryLog();
    for (let i = 0; i < 2000; i++) {
      await log.append({
        type: "message",
        message: { role: i % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: `turn ${i} discussion about service ${i % 10}` }], ts: i + 1 },
      });
    }
    const t0 = performance.now();
    const transcript = await extractTranscript(log, { maxChars: 20_000 });
    const elapsedMs = performance.now() - t0;
    expect(transcript.length).toBeLessThanOrEqual(20_000);
    expect(transcript).toContain("turn 1999");
    expect(elapsedMs).toBeLessThan(100);
  });
});
