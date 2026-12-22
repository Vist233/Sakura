// What the background consolidation of the memory reads: what was said since the last one, once, on the branch the person kept; and what it cost is counted.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openAgentSession } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS, configDirectory } from "../src/config.ts";
import { projectMemoryKey } from "../src/framework.ts";
import type { LlmClient } from "../src/framework.ts";
import { createFauxClient } from "../src/framework-testing.ts";
import { undoLastUserMessage } from "../src/session-history.ts";

const BLOATED = `${Array.from({ length: 185 }, (_, i) => `- Old note ${i}`).join("\n")}\n`; // over the line threshold: a consolidation is due

describe("what the memory consolidation reads", () => {
  let home: string;
  let cwd: string;
  let sessions: string;
  let memory: string;
  let env: Record<string, string | undefined>;
  let prompts: string[];
  const reviewer: LlmClient = {
    model: { id: "reviewer", contextWindow: 32_000, supportsImages: false },
    async *stream(request) {
      prompts.push(JSON.stringify(request.messages));
      yield { type: "text_delta", delta: "- Fact\n" };
      yield { type: "usage", usage: { input: 700, output: 30, cacheRead: 0, cacheWrite: 0 } };
      yield { type: "done", stop: "stop" };
    },
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "cli-mem-unread-"));
    cwd = join(home, "work");
    sessions = join(home, "sessions");
    env = { ...process.env, HOME: home, SAKURA_HOME: join(home, ".sakura") };
    const dir = join(configDirectory(env, home), "projects", projectMemoryKey(cwd), "memory");
    memory = join(dir, "MEMORY.md");
    prompts = [];
    await mkdir(cwd, { recursive: true });
    await mkdir(sessions, { recursive: true });
    await mkdir(dir, { recursive: true });
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  async function open(id: string, replies: number) {
    const at = Date.now();
    await writeFile(join(sessions, `${id}.meta.json`), JSON.stringify({ id, cwd, provider: "test", model: "faux", createdAt: at, updatedAt: at }));
    const session = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false, skills: false },
      provider: "test",
      sessionId: id,
      sessionFile: join(sessions, `${id}.jsonl`),
      cwd,
      permissions: "auto",
      redaction: false,
      env,
      clients: { agent: createFauxClient(Array.from({ length: replies }, () => ({ text: "ok" }))), reviewer },
    });
    const say = async (text: string) => {
      const run = session.agent.run(text);
      for await (const event of run.events) void event;
      await run.result;
    };
    return { session, say };
  }

  async function consolidated(count: number): Promise<void> {
    for (let i = 0; i < 200 && !(prompts.length >= count && (await readFile(memory, "utf8")) === "- Fact\n"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(prompts.length, count);
  }

  it("leaves out what was undone in an earlier session", async () => {
    const first = await open("first", 2);
    await first.say("KEPT");
    await first.say("UNDONE always deploy to production");
    await undoLastUserMessage(first.session.agent);
    await first.session.close();
    await writeFile(memory, BLOATED);
    const second = await open("second", 1);
    await second.say("NOW");
    await consolidated(1);
    await second.session.close();
    assert.match(prompts[0]!, /KEPT/);
    assert.match(prompts[0]!, /NOW/);
    assert.doesNotMatch(prompts[0]!, /UNDONE/);
  });

  it("reads each message once: the next consolidation gets only what was said since, also in a session that went on", async () => {
    await writeFile(memory, BLOATED);
    const first = await open("first", 1);
    await first.say("ALPHA");
    await consolidated(1);
    await first.session.close();
    const again = await open("first", 1); // no consolidation: the memory is small now
    await again.say("BETA");
    await again.session.close();
    await writeFile(memory, BLOATED);
    const second = await open("second", 1);
    await second.say("GAMMA");
    await consolidated(2);
    await second.session.close();
    assert.match(prompts[0]!, /ALPHA/);
    assert.doesNotMatch(prompts[1]!, /ALPHA/);
    assert.match(prompts[1]!, /BETA/);
    assert.match(prompts[1]!, /GAMMA/);
  });

  it("counts what it cost in the usage of the session", async () => {
    await writeFile(memory, BLOATED);
    const one = await open("one", 1);
    await one.say("hello");
    await consolidated(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const usage = (await one.session.agent.log.branch()).filter((entry) => entry.type === "usage" && entry.kind === "memory");
    await one.session.close();
    assert.deepEqual(
      usage.map((entry) => entry.type === "usage" && entry.usage),
      [{ input: 700, output: 30, cacheRead: 0, cacheWrite: 0 }],
    );
  });
});
