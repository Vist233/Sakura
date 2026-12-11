// Exact details of how the request is made larger after a reply that was cut off: by how much, never past the cap, and which messages count as the plugin's own asking again.
import { describe, expect, it } from "vitest";
import type { LlmRequest, Message } from "@sakura/kernel";
import { resiliencePlugin } from "../src/index.ts";

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], ts: 1 });
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }], ts: 1 });
const nudge = (id: string): Message => user(`[auto:${id}] asked again`);

/** What the request hook of the plugin gives for a request (undefined: it is left as it is). */
function adjust(messages: Message[], maxTokens?: number, options = {}): LlmRequest | undefined {
  const handlers = new Map<string, (input: never) => unknown>();
  resiliencePlugin(options).setup({ on: (name: string, handler: (input: never) => unknown) => void handlers.set(name, handler), emit: () => undefined } as never);
  const request = { system: "s", messages, tools: [], ...(maxTokens !== undefined ? { maxTokens } : {}) } as unknown as LlmRequest;
  return handlers.get("request")!(request as never) as LlmRequest | undefined;
}

describe("the room that is given again after a reply was cut off", () => {
  it("nothing is raised when no reply was asked for again", () => {
    expect(adjust([user("hi")])).toBeUndefined();
  });
  it("each round doubles the room, from the start of 8192 when the request names none", () => {
    expect(adjust([user("hi"), assistant(""), nudge("cut-empty")])?.maxTokens).toBe(16384);
    expect(adjust([user("hi"), assistant(""), nudge("cut-empty"), assistant(""), nudge("cut-empty")])?.maxTokens).toBe(32768);
  });
  it("it starts from the room the request had, and never goes past the cap of 32768", () => {
    expect(adjust([user("hi"), assistant(""), nudge("cut-empty")], 1000)?.maxTokens).toBe(2000);
    expect(adjust([user("hi"), assistant(""), nudge("cut-empty")], 30000)?.maxTokens).toBe(32768);
  });
  it("a request that already has the cap is left as it is (nothing larger can be asked)", () => {
    expect(adjust([user("hi"), assistant(""), nudge("cut-empty")], 32768)).toBeUndefined();
  });
  it("the numbers can be given: start, growth and cap", () => {
    const options = { maxTokens: { start: 100, cap: 500, growth: 3 } };
    expect(adjust([user("hi"), assistant(""), nudge("cut-empty")], undefined, options)?.maxTokens).toBe(300);
    expect(adjust([user("hi"), assistant(""), nudge("cut-empty"), assistant(""), nudge("cut-empty")], undefined, options)?.maxTokens).toBe(500);
  });
  it("only the asking again that raises the room counts: an empty reply that was asked again does not raise it", () => {
    expect(adjust([user("hi"), assistant(""), nudge("empty")])).toBeUndefined();
  });
});

describe("what is taken for the plugin's own message", () => {
  it("a user message that begins with the mark counts; a message that begins with a picture, or with other words, does not (and does not break)", () => {
    const withPicture: Message = {
      role: "user",
      content: [
        { type: "image", mediaType: "image/png", ref: "r" },
        { type: "text", text: "[auto:cut-empty] looks like one" },
      ],
      ts: 1,
    };
    expect(adjust([user("hi"), assistant(""), withPicture])).toBeUndefined();
    expect(adjust([user("hi"), assistant(""), user("please [auto:cut-empty] continue")])).toBeUndefined();
    expect(adjust([user("hi"), assistant(""), user("")])).toBeUndefined();
  });
  it("a nudge counts only when it follows a reply (an asking again is an answer to a reply): two in a row without a reply between are one round", () => {
    expect(adjust([user("hi"), nudge("cut-empty"), nudge("cut-empty")])?.maxTokens).toBe(16384);
  });
});

describe("how many times each reply is asked for again (the defaults)", () => {
  const cutReply = (stop: "length" | "stop", text = ""): Message => ({ role: "assistant", content: text ? [{ type: "text", text }] : [], ts: 1, stop });
  /** What the plugin does at the end of a turn whose last reply is `reply`, after `rounds` earlier askings of `id`. */
  function atTurnEnd(reply: Message, id: string, rounds: number, options = {}): { asked: boolean; emitted: unknown[] } {
    const handlers = new Map<string, (input: never) => unknown>();
    const emitted: unknown[] = [];
    resiliencePlugin(options).setup({ on: (name: string, handler: (input: never) => unknown) => void handlers.set(name, handler), emit: (data: unknown) => void emitted.push(data) } as never);
    const history: Message[] = [user("hi")];
    for (let round = 0; round < rounds; round++) history.push(reply, nudge(id));
    history.push(reply);
    const result = handlers.get("turn.end")!({ messages: history } as never);
    return { asked: result !== undefined, emitted };
  }

  it("a reply cut off before it wrote anything is asked for again twice, and then given up", () => {
    expect(atTurnEnd(cutReply("length"), "cut-empty", 1).asked).toBe(true);
    expect(atTurnEnd(cutReply("length"), "cut-empty", 2).asked).toBe(false);
    expect(atTurnEnd(cutReply("length"), "cut-empty", 2).emitted).toEqual([{ fix: "cut-empty", action: "gave up", attempts: 2 }]);
  });
  it("an empty reply is asked for again once", () => {
    expect(atTurnEnd(cutReply("stop"), "empty", 0).asked).toBe(true);
    expect(atTurnEnd(cutReply("stop"), "empty", 1).asked).toBe(false);
  });
  it("a reply cut off in its text is not asked for again unless that fix is switched on, and then twice", () => {
    expect(atTurnEnd(cutReply("length", "half a sentence"), "cut-text", 0).asked).toBe(false);
    expect(atTurnEnd(cutReply("length", "half a sentence"), "cut-text", 0, { cutText: {} }).asked).toBe(true);
    expect(atTurnEnd(cutReply("length", "half a sentence"), "cut-text", 1, { cutText: {} }).asked).toBe(true);
    expect(atTurnEnd(cutReply("length", "half a sentence"), "cut-text", 2, { cutText: {} }).asked).toBe(false);
  });
  it("the number of retries can be given, and a fix can be switched off", () => {
    expect(atTurnEnd(cutReply("stop"), "empty", 1, { empty: { retries: 3 } }).asked).toBe(true);
    expect(atTurnEnd(cutReply("stop"), "empty", 0, { empty: false }).asked).toBe(false);
  });
});
