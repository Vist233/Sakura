// Bug hunt round 3: logs written by 0.5.7 can hold the same call id in many turns (providers without ids got
// call_1, call_2, ... in every reply). Loading such a session must still give one card per call, each with its own
// content: a card id used twice makes the client merge or overwrite cards, and a snapshot must belong to its own call.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { replayUpdates } from "../../src/acp/replay.ts";
import { SNAPSHOT_ENTRY } from "../../src/acp/tool-mapping.ts";
import type { LogEntry } from "../../src/framework.ts";

let n = 0;
const entry = (message: object): LogEntry => ({ id: `e${++n}`, parentId: null, ts: 0, type: "message", message: { ts: 0, ...message } }) as LogEntry;
const custom = (customType: string, data: unknown): LogEntry => ({ id: `e${++n}`, parentId: null, ts: 0, type: "custom", customType, data }) as LogEntry;
const user = (text: string) => entry({ role: "user", content: [{ type: "text", text }] });
const call = (id: string, name: string, args: object) => entry({ role: "assistant", content: [{ type: "tool_call", id, name, args }] });
const result = (id: string, name: string, text: string) => entry({ role: "tool", toolCallId: id, toolName: name, content: [{ type: "text", text }] });

const cardIds = (updates: ReturnType<typeof replayUpdates>) => updates.filter((update) => update.sessionUpdate === "tool_call").map((update) => (update as { toolCallId: string }).toolCallId);

describe("replay of a log with call ids repeated across turns", () => {
  it("gives every call its own card id, and each update goes to its own card", () => {
    const log = [
      user("one"),
      call("call_1", "bash", { command: "ls" }),
      result("call_1", "bash", "first output"),
      user("two"),
      call("call_1", "bash", { command: "pwd" }),
      result("call_1", "bash", "second output"),
    ];
    const updates = replayUpdates(log, { cwd: "/w" });
    const ids = cardIds(updates);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 2, `card ids ${ids.join(",")}`);
    const ends = updates.filter((update) => update.sessionUpdate === "tool_call_update") as Array<{ toolCallId: string; rawOutput?: unknown; content?: unknown }>;
    assert.equal(ends.length, 2);
    assert.equal(ends[0]!.toolCallId, ids[0]);
    assert.equal(ends[1]!.toolCallId, ids[1]);
    assert.match(JSON.stringify(ends[1]), /second output/);
  });

  it("a later call with the same id and no file snapshot does not show the earlier call's diff", () => {
    const log = [
      user("one"),
      call("call_1", "write", { path: "a.txt", content: "new" }),
      custom(SNAPSHOT_ENTRY, { callId: "call_1", before: "old text", after: "new" }),
      result("call_1", "write", "written"),
      user("two"),
      call("call_1", "read", { path: "b.txt" }),
      result("call_1", "read", "contents of b"),
    ];
    const updates = replayUpdates(log, { cwd: "/w" });
    const ends = updates.filter((update) => update.sessionUpdate === "tool_call_update");
    assert.equal(ends.length, 2);
    assert.doesNotMatch(JSON.stringify(ends[1]), /old text/);
  });

  it("a log without repeated ids keeps its card ids as they are", () => {
    const log = [user("one"), call("t1", "bash", { command: "ls" }), result("t1", "bash", "out")];
    assert.deepEqual(cardIds(replayUpdates(log, { cwd: "/w" })), ["t1"]);
  });
});

describe("replay of a message that gave two calls one id", () => {
  it("each call gets its own card and the results go to them in order", () => {
    const log = [
      user("go"),
      entry({
        role: "assistant",
        content: [
          { type: "tool_call", id: "call_0", name: "bash", args: { command: "one" } },
          { type: "tool_call", id: "call_0", name: "bash", args: { command: "two" } },
        ],
      }),
      result("call_0", "bash", "output one"),
      result("call_0", "bash", "output two"),
    ];
    const updates = replayUpdates(log, { cwd: "/w" });
    const ids = cardIds(updates);
    assert.equal(new Set(ids).size, 2, `card ids ${ids.join(",")}`);
    const ends = updates.filter((update) => update.sessionUpdate === "tool_call_update") as Array<{ toolCallId: string }>;
    assert.deepEqual(
      ends.map((end) => end.toolCallId),
      ids,
    );
    assert.match(JSON.stringify(ends[1]), /output two/);
  });
});

describe("replay keeps the order of the calls in a message", () => {
  it("interleaved repeated ids (a, b, a) give cards in that order", () => {
    const log = [
      user("go"),
      entry({
        role: "assistant",
        content: [
          { type: "tool_call", id: "a", name: "bash", args: { command: "first" } },
          { type: "tool_call", id: "b", name: "bash", args: { command: "second" } },
          { type: "tool_call", id: "a", name: "bash", args: { command: "third" } },
        ],
      }),
    ];
    const starts = replayUpdates(log, { cwd: "/w" }).filter((update) => update.sessionUpdate === "tool_call");
    assert.deepEqual(
      starts.map((start) => (start as { toolCallId: string }).toolCallId),
      ["a", "b", "a~2"],
    );
    assert.match(JSON.stringify(starts[2]), /third/);
  });
});

describe("replay of a 0.5.7 log that the fixed kernel continued (found by review)", () => {
  it("the kernel's own renamed id (call_1~2) and the old repeats never share a card", () => {
    const log = [
      user("one"),
      call("call_1", "bash", { command: "a" }),
      result("call_1", "bash", "out a"),
      user("two"),
      call("call_1", "bash", { command: "b" }), // 0.5.7 repeated the id
      result("call_1", "bash", "out b"),
      user("three"),
      call("call_1~2", "bash", { command: "c" }), // the fixed kernel renamed the provider's call_1
      result("call_1~2", "bash", "out c"),
    ];
    const ids = cardIds(replayUpdates(log, { cwd: "/w" }));
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3, `card ids ${ids.join(",")}`);
  });
});
