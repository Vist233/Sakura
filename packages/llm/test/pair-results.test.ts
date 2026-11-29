// The wire's pairing guarantee (pairToolResults): every call answered right after its message, ids distinct
// within a message, no result standing alone; and a history that already follows the rule is left exactly as it is
// (anything else would change the bytes of old turns and lose the provider's prompt cache).
import { describe, expect, it } from "vitest";
import type { Message } from "@sakura/kernel";
import { createRng } from "@sakura/testing";
import { pairToolResults } from "../src/chat/request.ts";

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], ts: 1 });
const calls = (...ids: string[]): Message => ({ role: "assistant", content: ids.map((id) => ({ type: "tool_call" as const, id, name: "t", args: {} })), ts: 1 });
const result = (id: string, text = `r-${id}`): Message => ({ role: "tool", toolCallId: id, toolName: "t", content: [{ type: "text", text }], ts: 1 });
const shape = (messages: Message[]) =>
  messages.map((message) =>
    message.role === "tool"
      ? `tool:${message.toolCallId}:${message.content.map((part) => (part.type === "text" ? part.text : "")).join("")}`
      : message.role === "assistant"
        ? `assistant:${message.content.flatMap((part) => (part.type === "tool_call" ? [part.id] : [])).join(",")}`
        : message.role,
  );

describe("pairToolResults repairs what providers refuse", () => {
  it("a call without a result gets a note right after its message", () => {
    expect(shape(pairToolResults([user("u"), calls("a", "b"), result("a"), user("next")]))).toEqual(["user", "assistant:a,b", "tool:a:r-a", "tool:b:[No result was recorded for this call.]", "user"]);
  });

  it("a result whose call is not right before it is dropped, and that call gets a note", () => {
    expect(shape(pairToolResults([user("u"), calls("a"), user("cancelled"), result("a")]))).toEqual(["user", "assistant:a", "tool:a:[No result was recorded for this call.]", "user"]);
  });

  it("a result for an id the message does not have is dropped", () => {
    expect(shape(pairToolResults([calls("a"), result("a"), result("zzz")]))).toEqual(["assistant:a", "tool:a:r-a"]);
  });

  it("ids repeated in one message are told apart, and the results are matched in order", () => {
    expect(shape(pairToolResults([calls("x", "x", "x"), result("x", "one"), result("x", "two"), result("x", "three")]))).toEqual([
      "assistant:x,x~2,x~3",
      "tool:x:one",
      "tool:x~2:two",
      "tool:x~3:three",
    ]);
  });

  it("two results for one call: the first is kept", () => {
    expect(shape(pairToolResults([calls("a"), result("a", "first"), result("a", "second")]))).toEqual(["assistant:a", "tool:a:first"]);
  });

  it("results are put in the order of the calls", () => {
    expect(shape(pairToolResults([calls("a", "b"), result("b"), result("a")]))).toEqual(["assistant:a,b", "tool:a:r-a", "tool:b:r-b"]);
  });

  it("the same id in different turns is fine and each turn keeps its own result", () => {
    expect(shape(pairToolResults([calls("call_1"), result("call_1", "old"), user("u"), calls("call_1"), result("call_1", "new")]))).toEqual([
      "assistant:call_1",
      "tool:call_1:old",
      "user",
      "assistant:call_1",
      "tool:call_1:new",
    ]);
  });
});

describe("pairToolResults leaves a valid history exactly as it is", () => {
  for (const seed of Array.from({ length: 50 }, (_, index) => index + 1)) {
    it(`random valid history (seed ${seed})`, () => {
      const rng = createRng(seed);
      const history: Message[] = [];
      let id = 0;
      for (let turn = 0; turn < rng.int(1, 8); turn++) {
        history.push(user(`u${turn}`));
        if (rng.chance(0.7)) {
          const ids = Array.from({ length: rng.int(1, 4) }, () => `c${id++}`);
          history.push(calls(...ids));
          for (const callId of ids) history.push(result(callId));
        }
        history.push({ role: "assistant", content: [{ type: "text", text: `a${turn}` }], ts: 1 });
      }
      const repaired = pairToolResults(history);
      expect(repaired).toEqual(history);
      expect(JSON.stringify(repaired)).toBe(JSON.stringify(history));
    });
  }
});
