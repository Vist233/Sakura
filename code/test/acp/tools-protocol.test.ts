// Tool cards, the context meter and slash commands over the SDK client (L2).
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { methods } from "@agentclientprotocol/sdk";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { makeSandbox } from "../support/harness.ts";
import type { Sandbox } from "../support/harness.ts";
import { startHarness } from "./support/harness.ts";
import type { Harness } from "./support/harness.ts";
import { createSessions } from "../../src/acp/sessions.ts";
import { createAcpAgent } from "../../src/acp/agent.ts";
import { createLogger } from "../../src/acp/log.ts";
import { DEFAULT_SETTINGS } from "../../src/config.ts";
import { createSessionStore } from "../../src/session-store.ts";
import { openAgentSession } from "../../src/agent-session.ts";
import { scriptedClient } from "../support/scripted-client.ts";
import type { AcpUpdate } from "../../src/acp/types.ts";
import { MAX_TOOL_IMAGE_BYTES } from "../../src/acp/image-snapshot.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Update = SessionNotification["update"] & Record<string, unknown>;
const updates = (harness: Harness, kind: string): Update[] => harness.updates.map((item) => item.update as Update).filter((update) => update.sessionUpdate === kind);
const prompt = (harness: Harness, sessionId: string, text: string) => harness.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
const usage = { input: 4000, output: 100, cacheRead: 0, cacheWrite: 0 };

describe("tool cards over the SDK client (L2)", () => {
  let sandbox: Sandbox;
  let harness: Harness | undefined;
  beforeEach(async () => {
    sandbox = await makeSandbox();
    harness = undefined;
  });
  afterEach(async () => {
    await harness?.stop();
    await sandbox.cleanup();
  });
  // no review: the scripted model would otherwise answer the reviewer's questions too
  const start = (script: Parameters<typeof startHarness>[1]) => (harness = startHarness(sandbox, script, { permissions: "full-access" }));

  it("streams real command output under the same card before completion", async () => {
    let preview = false;
    harness = startHarness(
      sandbox,
      [{ toolCalls: [{ name: "bash", id: "stream", args: { command: "printf STREAM_EARLY; while [ ! -f release ]; do sleep 0.01; done; printf STREAM_LATE", timeout: 1 } }] }, { text: "done" }],
      {
        permissions: "full-access",
        onUpdate({ update }) {
          if (update.sessionUpdate === "tool_call_update" && update.toolCallId === "stream" && update.status === "in_progress" && JSON.stringify(update.content).includes("STREAM_EARLY")) {
            preview = true;
            writeFileSync(join(sandbox.directory, "release"), "ok");
          }
        },
      },
    );
    const { sessionId } = await harness.start();
    await prompt(harness, sessionId, "run it");
    assert.equal(preview, true);
    const cards = updates(harness, "tool_call_update");
    assert.equal(cards.at(-1)?.status, "completed");
    assert.match(JSON.stringify(cards.at(-1)?.content), /STREAM_EARLYSTREAM_LATE/);
    assert.doesNotMatch(JSON.stringify(cards), /__SAKURA_/);
  });

  it("applies the configured run budget to a real command and reports the pause", async () => {
    harness = startHarness(sandbox, [{ toolCalls: [{ name: "bash", id: "budget", args: { command: "sleep 5; touch exceeded-budget", timeout: 10 } }] }, { text: "must not continue" }], {
      settings: { timeLimitSeconds: 1 },
      permissions: "full-access",
    });
    const { sessionId } = await harness.start();
    assert.equal((await prompt(harness, sessionId, "run it")).stopReason, "refusal");
    await assert.rejects(readFile(join(sandbox.directory, "exceeded-budget")), { code: "ENOENT" });
    const text = JSON.stringify(harness.updates);
    assert.match(text, /budget is used up/);
    assert.doesNotMatch(text, /must not continue/);
  });

  it("cancels a streaming command without a late write or later progress", async () => {
    let cancellation: Promise<void> | undefined;
    harness = startHarness(
      sandbox,
      [{ toolCalls: [{ name: "bash", id: "cancel-stream", args: { command: "printf EARLY_CANCEL; sleep 10; touch should-not-exist", timeout: 3 } }] }, { text: "RESUMED" }],
      {
        permissions: "full-access",
        onUpdate({ sessionId, update }) {
          if (!cancellation && update.sessionUpdate === "tool_call_update" && update.status === "in_progress" && JSON.stringify(update.content).includes("EARLY_CANCEL"))
            cancellation = harness!.connection.agent.notify(methods.agent.session.cancel, { sessionId });
        },
      },
    );
    const { sessionId } = await harness.start();
    assert.equal((await prompt(harness, sessionId, "run it")).stopReason, "cancelled");
    assert.ok(cancellation);
    await cancellation;
    await assert.rejects(readFile(join(sandbox.directory, "should-not-exist")), { code: "ENOENT" });
    const end = harness.updates.length;
    await prompt(harness, sessionId, "continue");
    assert.ok(!harness.updates.slice(end).some(({ update }) => update.sessionUpdate === "tool_call_update"));
  });

  it("delivers image bytes and replays the same image after the source changes", async () => {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGN4uXjTfwAH9QM+2MSGHgAAAABJRU5ErkJggg==";
    await writeFile(join(sandbox.directory, "pixel.png"), Buffer.from(data, "base64"));
    start([{ toolCalls: [{ name: "read", id: "image", args: { path: "pixel.png" } }] }, { text: "seen" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "read the image");
    const image = () => {
      const card = updates(harness!, "tool_call_update")[0];
      assert.ok(card);
      return (card.content as Array<{ type: string; content?: { type: string; data?: string; mimeType?: string } }>).find((part) => part.content?.type === "image")?.content;
    };
    assert.deepEqual(image(), { type: "image", mimeType: "image/png", data });
    assert.deepEqual((updates(harness!, "tool_call_update")[0]!.rawOutput as { content: unknown[] }).content, [{ type: "image", mimeType: "image/png", data }]);
    await harness!.stop();
    await writeFile(join(sandbox.directory, "pixel.png"), "source replaced");
    start([]);
    await harness!.initialize();
    await harness!.connection.agent.request(methods.agent.session.load, { sessionId, cwd: sandbox.directory, mcpServers: [] });
    assert.deepEqual(image(), { type: "image", mimeType: "image/png", data });
  });

  it("omits an oversized image preview explicitly without failing or repeating the read", async () => {
    await writeFile(join(sandbox.directory, "large.png"), Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(MAX_TOOL_IMAGE_BYTES)]));
    start([{ toolCalls: [{ name: "read", id: "large-image", args: { path: "large.png" } }] }, { text: "continued" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "read the image");
    const cards = updates(harness!, "tool_call_update");
    assert.equal(cards.length, 1);
    assert.equal(cards[0]?.status, "completed");
    assert.match(JSON.stringify(cards[0]?.content), /preview.*omitted/);
    assert.doesNotMatch(JSON.stringify(cards[0]?.content), /"type":"image"/);
  });

  it("a new file: the completed update carries a diff against nothing; the file exists", async () => {
    start([{ toolCalls: [{ name: "write", id: "w1", args: { path: "notes.txt", content: "hello" } }] }, { text: "done", usage }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "write it");
    const [card] = updates(harness!, "tool_call");
    assert.equal(card!.toolCallId, "w1");
    assert.equal(card!.kind, "edit");
    assert.equal(card!.status, "in_progress");
    assert.deepEqual(card!.locations, [{ path: join(sandbox.directory, "notes.txt") }]);
    const [done] = updates(harness!, "tool_call_update");
    assert.equal(done!.status, "completed");
    assert.deepEqual((done!.content as Array<{ type: string }>)[0], { type: "diff", path: join(sandbox.directory, "notes.txt"), oldText: null, newText: "hello" });
    assert.equal(await readFile(join(sandbox.directory, "notes.txt"), "utf8"), "hello");
  });

  it("overwriting a file: the diff starts from what the file held", async () => {
    await writeFile(join(sandbox.directory, "a.txt"), "before");
    start([{ toolCalls: [{ name: "write", id: "w2", args: { path: "a.txt", content: "after" } }] }, { text: "ok" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "overwrite");
    assert.deepEqual((updates(harness!, "tool_call_update")[0]!.content as Array<{ type: string }>)[0], { type: "diff", path: join(sandbox.directory, "a.txt"), oldText: "before", newText: "after" });
  });

  it("an edit sends one complete file diff and replays that same diff after the file changes again", async () => {
    const before = "header\none two three\nfooter\n";
    const after = "header\none 2 THREE\nfooter\n";
    await writeFile(join(sandbox.directory, "e.txt"), before);
    start([
      {
        toolCalls: [
          {
            name: "edit",
            id: "whole-file",
            args: {
              path: "e.txt",
              edits: [
                { oldText: "two", newText: "2" },
                { oldText: "three", newText: "THREE" },
              ],
            },
          },
        ],
      },
      { text: "done" },
    ]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "edit it");
    const expected = { type: "diff", path: join(sandbox.directory, "e.txt"), oldText: before, newText: after };
    const live = updates(harness!, "tool_call_update").find((update) => update.toolCallId === "whole-file")!;
    assert.deepEqual(
      (live.content as Array<{ type: string }>).filter((part) => part.type === "diff"),
      [expected],
    );
    await writeFile(join(sandbox.directory, "e.txt"), "an unrelated later version");
    harness!.updates.length = 0;
    await harness!.connection.agent.request(methods.agent.session.load, { sessionId, cwd: sandbox.directory, mcpServers: [] });
    const replayed = updates(harness!, "tool_call_update").find((update) => update.toolCallId === "whole-file")!;
    assert.deepEqual(replayed.content, live.content);
  });

  it("overwriting a large file shows no diff card, only what the call wrote, rather than a new file or truncated file text", async () => {
    await writeFile(join(sandbox.directory, "large.txt"), "x".repeat(210_000));
    start([{ toolCalls: [{ name: "write", id: "large", args: { path: "large.txt", content: "small replacement" } }] }, { text: "done" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "overwrite it");
    const content = updates(harness!, "tool_call_update")[0]!.content as Array<{ type: string }>;
    assert.equal(
      content.some((part) => part.type === "diff"),
      false,
    );
    assert.match(JSON.stringify(content), /No full diff/);
    assert.match(JSON.stringify(content), /Wrote 1 lines/);
  });

  it("editing a large file lists each replaced piece from the call as text, not as a diff card", async () => {
    await writeFile(join(sandbox.directory, "big.ts"), `${"// filler\n".repeat(3_000)}const answer = 41;\nconst name = "old";\n`);
    const edits = [
      { oldText: "const answer = 41;", newText: "const answer = 42;" },
      { oldText: 'const name = "old";', newText: 'const name = "new";\nconst extra = true;' },
    ];
    start([{ toolCalls: [{ name: "edit", id: "big-edit", args: { path: "big.ts", edits } }] }, { text: "done" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "edit it");
    const content = updates(harness!, "tool_call_update").find((update) => update.toolCallId === "big-edit")!.content as Array<{ type: string; content?: { text?: string } }>;
    assert.equal(
      content.some((part) => part.type === "diff"),
      false,
    );
    const shown = content.map((part) => part.content?.text ?? "").join("\n");
    assert.match(shown, /No full diff/);
    assert.match(shown, /Change 1 of 2:\n- const answer = 41;\n\+ const answer = 42;/);
    assert.match(shown, /Change 2 of 2:\n- const name = "old";\n\+ const name = "new";\n\+ const extra = true;/);
  });

  it("binary old content is unknown, not an absent file", async () => {
    await writeFile(join(sandbox.directory, "binary.txt"), Buffer.from([0, 255, 1]));
    start([{ toolCalls: [{ name: "write", id: "binary", args: { path: "binary.txt", content: "text" } }] }, { text: "done" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "overwrite");
    assert.equal(
      (updates(harness!, "tool_call_update")[0]!.content as Array<{ type: string }>).some((part) => part.type === "diff"),
      false,
    );
  });

  it("a snapshot storage failure never repeats a successful edit", async () => {
    await writeFile(join(sandbox.directory, "once.txt"), "x");
    harness = startHarness(sandbox, [{ toolCalls: [{ name: "edit", id: "once", args: { path: "once.txt", edits: [{ oldText: "x", newText: "xx" }] } }] }, { text: "done" }], {
      permissions: "full-access",
      onOpen: (request) => {
        request.extraPlugins!.push({
          name: "fail-snapshot-storage",
          setup() {},
          async prepare({ log }) {
            const append = log.append.bind(log);
            log.append = (entry) => {
              if (entry.type === "custom" && entry.customType === "acp_file_snapshot") return Promise.reject(new Error("snapshot storage unavailable"));
              return append(entry);
            };
          },
        });
      },
    });
    const { sessionId } = await harness.start();
    await prompt(harness, sessionId, "edit once");
    assert.equal(updates(harness, "tool_call_update")[0]!.status, "completed");
    assert.equal(await readFile(join(sandbox.directory, "once.txt"), "utf8"), "xx");
  });

  it("sessions with the same provider tool-call id keep independent file snapshots", async () => {
    await writeFile(join(sandbox.directory, "a.txt"), "old A");
    await writeFile(join(sandbox.directory, "b.txt"), "old B");
    const sessions = createSessions({
      settings: DEFAULT_SETTINGS,
      store: createSessionStore(join(sandbox.directory, "isolated-sessions")),
      env: {},
      permissions: "full-access",
      allowFullAccess: true,
      log: createLogger(() => undefined, "off"),
      open: openAgentSession,
      clients: {
        agent: scriptedClient((request) => {
          if (request.messages.some((message) => message.role === "tool")) return { text: "done" };
          const a = JSON.stringify(request.messages).includes("write A");
          return { toolCalls: [{ id: "same-provider-id", name: "write", args: { path: a ? "a.txt" : "b.txt", content: a ? "new A" : "new B" } }] };
        }),
      },
    });
    const agent = createAcpAgent({ sessions, identity: { name: "test", title: "test", version: "test" }, log: createLogger(() => undefined, "off") });
    const a = await sessions.create(sandbox.directory);
    const b = await sessions.create(sandbox.directory);
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const updatesA: AcpUpdate[] = [];
    const channel = {
      update: async (id: string, update: AcpUpdate) => {
        if (id === a) updatesA.push(update);
        if (id === a && update.sessionUpdate === "tool_call") {
          entered();
          await gate;
        }
      },
    };
    const first = agent.prompt({ sessionId: a, prompt: [{ type: "text", text: "write A" }] }, channel);
    try {
      await blocked;
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await sessions.history(a)).some((entry) => entry.type === "custom" && entry.customType === "acp_file_snapshot")) break;
        await sleep(2);
      }
      assert.equal(await readFile(join(sandbox.directory, "a.txt"), "utf8"), "new A");
      await agent.prompt({ sessionId: b, prompt: [{ type: "text", text: "write B" }] }, channel);
      release();
      await first;
      const done = updatesA.find((update) => update.sessionUpdate === "tool_call_update");
      assert.ok(done?.sessionUpdate === "tool_call_update");
      assert.deepEqual(done.content[0], { type: "diff", path: join(sandbox.directory, "a.txt"), oldText: "old A", newText: "new A" });
    } finally {
      release();
      await first.catch(() => undefined);
      await sessions.closeAll();
    }
  });

  it("an edit shows old and new text; a failing edit shows its error with status failed", async () => {
    await writeFile(join(sandbox.directory, "e.txt"), "one two three");
    start([
      { toolCalls: [{ name: "edit", id: "e1", args: { path: "e.txt", edits: [{ oldText: "two", newText: "2" }] } }] },
      { toolCalls: [{ name: "edit", id: "e2", args: { path: "e.txt", edits: [{ oldText: "missing text", newText: "x" }] } }] },
      { text: "done" },
    ]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "edit twice");
    const cards = updates(harness!, "tool_call");
    assert.deepEqual(cards[0]!.content, []);
    const results = updates(harness!, "tool_call_update");
    assert.deepEqual((results[0]!.content as Array<{ type: string }>)[0], { type: "diff", path: join(sandbox.directory, "e.txt"), oldText: "one two three", newText: "one 2 three" });
    assert.deepEqual(
      results.map((result) => result.status),
      ["completed", "failed"],
    );
    assert.equal(await readFile(join(sandbox.directory, "e.txt"), "utf8"), "one 2 three");
  });

  it("a command: kind execute, its output as text", async () => {
    start([{ toolCalls: [{ name: "bash", id: "b1", args: { command: "echo hello-from-bash" } }] }, { text: "done" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "run it");
    assert.equal(updates(harness!, "tool_call")[0]!.kind, "execute");
    const text = JSON.stringify(updates(harness!, "tool_call_update")[0]!.content);
    assert.match(text, /hello-from-bash/);
  });

  it("a read: kind read with the absolute location", async () => {
    await writeFile(join(sandbox.directory, "r.txt"), "line1\nline2\n");
    start([{ toolCalls: [{ name: "read", id: "r1", args: { path: "r.txt" } }] }, { text: "done" }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "read it");
    const [card] = updates(harness!, "tool_call");
    assert.equal(card!.kind, "read");
    assert.deepEqual(card!.locations, [{ path: join(sandbox.directory, "r.txt") }]);
  });

  it("order: every update of a call comes after its tool_call, ids are unique, nothing after the response", async () => {
    start([
      {
        toolCalls: [
          { name: "bash", id: "x1", args: { command: "true" } },
          { name: "bash", id: "x2", args: { command: "true" } },
        ],
      },
      { text: "done", usage },
    ]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "two commands");
    const seen = new Set<string>();
    const closed = new Set<string>();
    for (const item of harness!.updates) {
      const update = item.update as Update;
      if (update.sessionUpdate === "tool_call") {
        assert.ok(!seen.has(String(update.toolCallId)), "unique ids");
        seen.add(String(update.toolCallId));
      } else if (update.sessionUpdate === "tool_call_update") {
        assert.ok(seen.has(String(update.toolCallId)), "the call was announced first");
        assert.ok(!closed.has(String(update.toolCallId)), "one result per call");
        closed.add(String(update.toolCallId));
      }
    }
    assert.deepEqual([...closed].sort(), ["x1", "x2"]);
    const count = harness!.updates.length;
    await sleep(60);
    assert.equal(harness!.updates.length, count);
  });

  it("usage_update follows a reply that reports usage, with the model's window", async () => {
    start([{ text: "hi", usage }]);
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "hi");
    const meter = updates(harness!, "usage_update");
    assert.equal(meter.at(-1)!.used, 4100);
    assert.ok(Number(meter.at(-1)!.size) > 0);
  });

  it("available_commands_update follows session/new and lists the commands", async () => {
    start([]);
    await harness!.start();
    await sleep(50);
    const [menu] = updates(harness!, "available_commands_update");
    assert.deepEqual(
      (menu!.availableCommands as Array<{ name: string }>).map((command) => command.name),
      ["compact", "status", "goal", "undo", "fork", "review", "init", "mcp", "loop", "in"],
    );
  });

  it("/status answers with the table and starts no run", async () => {
    start([]);
    const { sessionId } = await harness!.start();
    const response = await prompt(harness!, sessionId, "/status");
    assert.equal(response.stopReason, "end_turn");
    const text = updates(harness!, "agent_message_chunk")
      .map((update) => (update.content as { text: string }).text)
      .join("");
    assert.match(text, /\| \*\*Session\*\*/);
    assert.match(text, /full-access/);
  });

  it("/compact summarises the conversation, says so and moves the meter", async () => {
    start((request, index) =>
      request.system.includes("summar") || JSON.stringify(request.messages).includes("<conversation>")
        ? { text: "SUMMARY" }
        : { text: `reply ${index}`, usage: { input: 3000, output: 50, cacheRead: 0, cacheWrite: 0 } },
    );
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, `first ${"word ".repeat(2000)}`);
    await prompt(harness!, sessionId, `second ${"word ".repeat(2000)}`);
    const before = harness!.updates.length;
    const response = await prompt(harness!, sessionId, "/compact");
    assert.equal(response.stopReason, "end_turn");
    const after = harness!.updates.slice(before).map((item) => item.update as Update);
    assert.ok(
      after.some((update) => update.sessionUpdate === "agent_message_chunk" && /Context compacted/.test((update.content as { text: string }).text)),
      JSON.stringify(after.map((u) => u.sessionUpdate)),
    );
    assert.ok(after.some((update) => update.sessionUpdate === "usage_update"));
  });

  it("an unknown slash command is an ordinary prompt", async () => {
    start((request) => ({ text: JSON.stringify(request.messages).includes("/frobnicate") ? "got it" : "missed" }));
    const { sessionId } = await harness!.start();
    await prompt(harness!, sessionId, "/frobnicate now");
    assert.equal(
      updates(harness!, "agent_message_chunk")
        .map((update) => (update.content as { text: string }).text)
        .join(""),
      "got it",
    );
  });

  describe("/goal", () => {
    const text = (from = 0) =>
      updates(harness!, "agent_message_chunk")
        .slice(from)
        .map((update) => (update.content as { text: string }).text)
        .join("");
    // the goal check asks the model for a checklist; the first answer leaves an item open, the second closes it
    const checking = () => {
      let checks = 0;
      return (request: { messages: Array<{ content: Array<{ type: string; text?: string }> }> }) => {
        const last =
          request.messages
            .at(-1)
            ?.content.map((part) => part.text ?? "")
            .join("") ?? "";
        if (last.includes("about to stop")) return { text: ++checks === 1 ? "- [todo] the tests pass :: not run yet" : "- [done] the tests pass :: ran them" };
        return { text: "working on it" };
      };
    };

    it("alone it says there is no goal; it starts no run", async () => {
      start([]);
      const { sessionId } = await harness!.start();
      const response = await prompt(harness!, sessionId, "/goal");
      assert.equal(response.stopReason, "end_turn");
      assert.match(text(), /No goal is set/);
    });

    it("sets the goal, works on it with the objective as the prompt, echoes the goal check, and ends when it is reached", async () => {
      start(checking());
      const { sessionId } = await harness!.start();
      const response = await prompt(harness!, sessionId, "/goal make the tests pass");
      assert.equal(response.stopReason, "end_turn");
      const said = text();
      assert.match(said, /Goal set/);
      assert.match(said, /Goal check: the goal is not finished yet/);
      assert.match(said, /the tests pass/);
      assert.match(said, /Goal reached/);
      assert.match(said, /working on it/);
      const shown = await prompt(harness!, sessionId, "/goal");
      assert.equal(shown.stopReason, "end_turn");
      assert.match(text(), /Goal \(complete\): make the tests pass/);
    });

    it("clear (and off) ends the goal", async () => {
      start(checking());
      const { sessionId } = await harness!.start();
      await harness!.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "/goal make the tests pass" }] });
      const before = updates(harness!, "agent_message_chunk").length;
      await prompt(harness!, sessionId, "/goal clear");
      assert.match(text(before), /Goal cleared/);
      await prompt(harness!, sessionId, "/goal off");
      assert.match(text(), /Goal cleared/);
    });

    it("cannot be changed while a turn runs", async () => {
      start([{ hang: true }]);
      const { sessionId } = await harness!.start();
      const running = prompt(harness!, sessionId, "wait");
      await sleep(100);
      await assert.rejects(prompt(harness!, sessionId, "/goal something"), (error: { code?: number }) => error.code === -32001);
      await harness!.connection.agent.notify(methods.agent.session.cancel, { sessionId });
      await running;
    });
  });

  describe("/undo, /fork, /review, /init and /mcp", () => {
    const said = () =>
      updates(harness!, "agent_message_chunk")
        .map((update) => (update.content as { text: string }).text)
        .join("");

    it("/undo goes back to before the last message, shows it again, and the model no longer sees it", async () => {
      let sent: string[] = [];
      start((request) => {
        sent = request.messages.map((message) => JSON.stringify(message.content));
        return { text: "reply" };
      });
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "first question");
      await prompt(harness!, sessionId, "second question");
      const response = await prompt(harness!, sessionId, "/undo");
      assert.equal(response.stopReason, "end_turn");
      assert.match(said(), /Went back to before your last message[\s\S]*second question/);
      await prompt(harness!, sessionId, "a different question");
      const all = sent.join(" ");
      assert.match(all, /first question/);
      assert.match(all, /a different question/);
      assert.doesNotMatch(all, /second question/);
    });

    it("repeated /undo follows the active branch over ACP and excludes discarded prompts", async () => {
      let sent = "";
      start((request) => {
        sent = JSON.stringify(request.messages);
        return { text: "reply" };
      });
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "discarded first");
      await prompt(harness!, sessionId, "discarded second");
      await prompt(harness!, sessionId, "/undo");
      await prompt(harness!, sessionId, "/undo");
      await prompt(harness!, sessionId, "/undo");
      assert.match(said(), /no message to undo/);
      await prompt(harness!, sessionId, "replacement branch");
      assert.match(sent, /replacement branch/);
      assert.doesNotMatch(sent, /discarded first|discarded second/);
    });

    it("/undo with nothing to undo says so", async () => {
      start([]);
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "/undo");
      assert.match(said(), /no message to undo/);
    });

    it("/fork copies the conversation into a new stored session, tells the id and the limit, and leaves this session alone", async () => {
      start([{ text: "one" }, { text: "two" }]);
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "talk to me");
      await prompt(harness!, sessionId, "/fork");
      const match = /Forked into session ([0-9a-f-]{36})/.exec(said());
      assert.ok(match, said());
      assert.match(said(), /session\/load/);
      const child = JSON.parse(await readFile(join(sandbox.directory, "sessions", `${match![1]}.meta.json`), "utf8"));
      assert.equal(child.parentId, sessionId);
      assert.equal(child.title, "fork: talk to me");
      assert.ok((await readFile(join(sandbox.directory, "sessions", `${match![1]}.jsonl`), "utf8")).includes("talk to me"));
      assert.equal((await prompt(harness!, sessionId, "still here?")).stopReason, "end_turn");
    });

    it("a forked session replays the tool screenshots of the original from the original's image folder", async () => {
      const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGN4uXjTfwAH9QM+2MSGHgAAAABJRU5ErkJggg==";
      await writeFile(join(sandbox.directory, "shot.png"), Buffer.from(data, "base64"));
      start([{ toolCalls: [{ name: "read", id: "shot", args: { path: "shot.png" } }] }, { text: "seen" }]);
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "look at the screenshot");
      await prompt(harness!, sessionId, "/fork");
      const child = /Forked into session ([0-9a-f-]{36})/.exec(said())![1]!;
      const sessions = join(sandbox.directory, "sessions");
      assert.deepEqual(await readdir(join(sessions, `${sessionId}.images`)).then((files) => files.length), 1);
      await assert.rejects(readdir(join(sessions, `${child}.images`)), { code: "ENOENT" }, "a fork copies no image files");
      harness!.updates.length = 0;
      await harness!.connection.agent.request(methods.agent.session.load, { sessionId: child, cwd: sandbox.directory, mcpServers: [] });
      const card = updates(harness!, "tool_call_update").find((update) => update.toolCallId === "shot")!;
      assert.ok((card.content as Array<{ content?: { type: string; data?: string } }>).some((part) => part.content?.type === "image" && part.content.data === data));
    });

    it("/fork before anything was said has nothing to copy", async () => {
      start([]);
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "/fork");
      assert.match(said(), /nothing to fork yet/);
    });

    it("/review and /init send the terminal's prompts to the agent", async () => {
      const seen: string[] = [];
      start((request) => {
        seen.push(JSON.stringify(request.messages.at(-1)!.content));
        return { text: "ok" };
      });
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "/review the error handling");
      await prompt(harness!, sessionId, "/init");
      assert.match(seen[0]!, /\[\/review\] Review the uncommitted changes[\s\S]*Focus of this review: the error handling/);
      assert.match(seen[1]!, /\[\/init\] Create an AGENTS.md/);
    });

    it("/mcp says when no server is configured", async () => {
      start([]);
      const { sessionId } = await harness!.start();
      await prompt(harness!, sessionId, "/mcp");
      assert.match(said(), /No MCP servers are configured/);
    });

    it("/mcp shows the servers the client listed and whether they connected", async () => {
      start([]);
      await harness!.initialize();
      const created = await harness!.connection.agent.request(methods.agent.session.new, {
        cwd: sandbox.directory,
        mcpServers: [{ name: "stub", command: process.execPath, args: [new URL("./support/mcp-stub.mjs", import.meta.url).pathname], env: [] }],
      });
      await prompt(harness!, created.sessionId, "/mcp");
      assert.match(said(), /\| `stub` \| connected \| 1 \|/);
    });
  });
});
