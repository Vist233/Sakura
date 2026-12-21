import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openAgentSession } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS, configDirectory } from "../src/config.ts";
import { projectMemoryKey } from "../src/framework.ts";
import type { LlmClient } from "../src/framework.ts";
import { createFauxClient } from "../src/framework-testing.ts";

describe("CLI automatic background memory consolidation", () => {
  it("triggers Method-2 consolidation automatically on run_end when MEMORY.md exceeds index threshold, and stays idle when below threshold", async () => {
    const home = await mkdtemp(join(tmpdir(), "cli-mem-auto-"));
    const cwd = join(home, "work");
    const sessionsDir = join(home, "sessions");
    await mkdir(cwd, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });

    const env = { ...process.env, HOME: home, SAKURA_HOME: join(home, ".sakura") };
    const memDir = join(configDirectory(env, home), "projects", projectMemoryKey(cwd), "memory");
    const memPath = join(memDir, "MEMORY.md");
    await mkdir(memDir, { recursive: true });

    const globalPath = join(env.SAKURA_HOME, "memory", "MEMORY.md");
    await mkdir(join(env.SAKURA_HOME, "memory"), { recursive: true });
    await writeFile(globalPath, "GLOBAL_READ_ONLY");
    try {
      // Case 1: below threshold (2 lines, 0 other sessions) -> reviewer client is NOT called
      await writeFile(memPath, "- Database: PostgreSQL 16\n- City: Beijing\n", "utf8");
      const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36);
      let sent = "";
      let reviewerCalls = 0;
      const countingReviewer: LlmClient = {
        model: { id: "reviewer", contextWindow: 32_000, supportsImages: false },
        async *stream(request) {
          sent = JSON.stringify(request.messages);
          reviewerCalls += 1;
          yield { type: "text_delta", delta: "- Database: SQLite\n- City: Hangzhou\n" };
          yield { type: "done", stop: "stop" };
        },
      };
      const s1 = await openAgentSession({
        settings: { ...DEFAULT_SETTINGS, browser: false, skills: false },
        provider: "test",
        sessionId: "s1",
        sessionFile: join(sessionsDir, "s1.jsonl"),
        cwd,
        permissions: "auto",
        redaction: true,
        env,
        clients: { agent: createFauxClient([{ text: "ok" }]), reviewer: countingReviewer },
      });
      const h1 = s1.agent.run("hello");
      for await (const _ev of h1.events) void _ev;
      await h1.result;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(reviewerCalls, 0);
      await s1.close();

      // Case 2: above threshold (185 lines > 180) -> auto-consolidation fires in background after run_end and overwrites MEMORY.md
      const bloated = Array.from({ length: 185 }, (_, i) => `- Old note ${i}`).join("\n");
      await writeFile(memPath, `${bloated}\n`, "utf8");

      await writeFile(join(sessionsDir, "s2.meta.json"), JSON.stringify({ id: "s2", cwd: join(home, "other") }));
      const foreign = await openAgentSession({
        settings: { ...DEFAULT_SETTINGS, browser: false, skills: false },
        provider: "test",
        sessionId: "s2",
        sessionFile: join(sessionsDir, "s2.jsonl"),
        cwd,
        permissions: "auto",
        redaction: true,
        env,
        clients: { agent: createFauxClient([{ text: "ok" }]), reviewer: countingReviewer },
      });
      try {
        const run = foreign.agent.run("OTHER_PROJECT");
        for await (const event of run.events) void event;
        await run.result;
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(reviewerCalls, 0);
        assert.equal(await readFile(memPath, "utf8"), bloated + "\n");
      } finally {
        await foreign.close();
      }
      const s2 = await openAgentSession({
        settings: { ...DEFAULT_SETTINGS, browser: false, skills: false },
        provider: "test",
        sessionId: "local",
        sessionFile: join(sessionsDir, "local.jsonl"),
        cwd,
        permissions: "auto",
        redaction: true,
        env,
        clients: { agent: createFauxClient([{ text: "Updated to SQLite." }]), reviewer: countingReviewer },
      });
      const h2 = s2.agent.run("We migrated to SQLite and moved to Hangzhou. Token " + secret);
      for await (const _ev of h2.events) void _ev;
      await h2.result;

      // Poll briefly for background consolidation to finish
      let content = "";
      for (let i = 0; i < 30; i++) {
        content = await readFile(memPath, "utf8");
        if (content.includes("SQLite")) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(reviewerCalls, 1);
      assert.match(sent, /migrated to SQLite/);
      assert.doesNotMatch(sent, /GLOBAL_READ_ONLY|OTHER_PROJECT/);
      assert.equal(sent.includes(secret), false);
      assert.equal(content, "- Database: SQLite\n- City: Hangzhou\n");
      await s2.close();
      assert.equal(await readFile(globalPath, "utf8"), "GLOBAL_READ_ONLY");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

// Closing a session while its background consolidation waits on the model: the close is prompt, MEMORY.md is the old one, and no lock or temp file is left.
describe("closing a session during memory consolidation", () => {
  for (const kind of ["a model that stops on abort", "a model that never answers and ignores the abort"] as const) {
    it(`returns promptly and leaves the old MEMORY.md, with ${kind}`, async () => {
      const home = await mkdtemp(join(tmpdir(), "cli-mem-close-"));
      const cwd = join(home, "work");
      const sessionsDir = join(home, "sessions");
      await mkdir(cwd, { recursive: true });
      await mkdir(sessionsDir, { recursive: true });
      const env = { ...process.env, HOME: home, SAKURA_HOME: join(home, ".sakura") };
      const memDir = join(configDirectory(env, home), "projects", projectMemoryKey(cwd), "memory");
      const memPath = join(memDir, "MEMORY.md");
      await mkdir(memDir, { recursive: true });
      const bloated = `${Array.from({ length: 185 }, (_, i) => `- Old note ${i}`).join("\n")}\n`;
      await writeFile(memPath, bloated, "utf8");
      let called!: () => void;
      const reviewerCalled = new Promise<void>((resolve) => {
        called = resolve;
      });
      const stalled: LlmClient = {
        model: { id: "reviewer", contextWindow: 32_000, supportsImages: false },
        async *stream(_request, signal) {
          called();
          yield { type: "text_delta", delta: "- partial" };
          await new Promise<void>((resolve) => {
            if (kind !== "a model that stops on abort") return;
            if (signal?.aborted) resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          yield { type: "text_delta", delta: " never" };
          yield { type: "done", stop: "stop" };
        },
      };
      const session = await openAgentSession({
        settings: { ...DEFAULT_SETTINGS, browser: false, skills: false },
        provider: "test",
        sessionId: "s",
        sessionFile: join(sessionsDir, "s.jsonl"),
        cwd,
        permissions: "auto",
        redaction: false,
        env,
        clients: { agent: createFauxClient([{ text: "ok" }]), reviewer: stalled },
      });
      try {
        const run = session.agent.run("hello");
        for await (const event of run.events) void event;
        await run.result;
        await reviewerCalled;
        const closed = await Promise.race([session.close().then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("hung"), 3000))]);
        assert.equal(closed, "closed");
        assert.equal(await readFile(memPath, "utf8"), bloated);
        assert.deepEqual(
          (await readdir(memDir)).filter((name) => name.startsWith(".consolidate.lock") || name.startsWith(".memory-tmp")),
          [],
        );
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  }
});

// A consolidation that fails (here: the reply was cut) is told to the person and recorded in the session; MEMORY.md is unchanged.
describe("a failed memory consolidation", () => {
  it("is told through onNotice and recorded in the session log, and MEMORY.md stays as it was", async () => {
    const home = await mkdtemp(join(tmpdir(), "cli-mem-fail-"));
    const cwd = join(home, "work");
    const sessionsDir = join(home, "sessions");
    await mkdir(cwd, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    const env = { ...process.env, HOME: home, SAKURA_HOME: join(home, ".sakura") };
    const memDir = join(configDirectory(env, home), "projects", projectMemoryKey(cwd), "memory");
    const memPath = join(memDir, "MEMORY.md");
    await mkdir(memDir, { recursive: true });
    const bloated = `${Array.from({ length: 185 }, (_, i) => `- Old note ${i}`).join("\n")}\n`;
    await writeFile(memPath, bloated, "utf8");
    const cut: LlmClient = {
      model: { id: "reviewer", contextWindow: 32_000, supportsImages: false },
      async *stream() {
        yield { type: "text_delta", delta: "- half" };
        yield { type: "done", stop: "length" };
      },
    };
    const notices: string[] = [];
    let told!: () => void;
    const toldOnce = new Promise<void>((resolve) => {
      told = resolve;
    });
    const session = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false, skills: false },
      provider: "test",
      sessionId: "s",
      sessionFile: join(sessionsDir, "s.jsonl"),
      cwd,
      permissions: "auto",
      redaction: false,
      env,
      clients: { agent: createFauxClient([{ text: "ok" }]), reviewer: cut },
      onNotice: (message) => {
        notices.push(message);
        told();
      },
    });
    try {
      const run = session.agent.run("hello");
      for await (const event of run.events) void event;
      await run.result;
      await Promise.race([toldOnce, new Promise((resolve) => setTimeout(resolve, 3000))]);
      assert.equal(notices.length, 1);
      assert.match(notices[0]!, /memory consolidation failed.*stop=length.*MEMORY\.md was not changed/i);
      assert.equal(await readFile(memPath, "utf8"), bloated);
      const entries = await session.agent.log.branch();
      assert.ok(entries.some((entry) => entry.type === "custom" && entry.customType === "memory_consolidation"));
    } finally {
      await session.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
