// Exact details of reading the stream of a provider: what a data line is, what is an empty piece, in which order the calls come out.
import { describe, expect, it } from "vitest";
import type { LlmEvent } from "@sakura/kernel";
import { defaultCompat } from "../src/chat/compat.ts";
import { parseChatStream, sseData } from "../src/chat/stream.ts";
import { bytesStream, chunk, collect } from "./helpers.ts";

const compat = { ...defaultCompat, vendor: "test" };
const parse = (text: string): Promise<LlmEvent[]> => collect(parseChatStream(bytesStream([text]), compat));
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

describe("data lines", () => {
  it("with a space after the colon or without one: the same, and the first character is never lost", async () => {
    expect(await collect(sseData(bytesStream(["data:abc\n", "data: def\n", "data:   ghi\n"])))).toEqual(["abc", "def", "ghi"]);
  });
  it("the last line without a newline at the end is a line too, with the same rule", async () => {
    expect(await collect(sseData(bytesStream(["data:abc\ndata:xyz"])))).toEqual(["abc", "xyz"]);
    expect(await collect(sseData(bytesStream(["data: xyz\r"])))).toEqual(["xyz"]);
  });
  it("lines that are not data (a comment, an event name, a blank line) are not given", async () => {
    expect(await collect(sseData(bytesStream([": ping\nevent: x\n\ndata: a\n"])))).toEqual(["a"]);
  });
});

describe("what a chunk gives", () => {
  it("an empty piece of text and a missing one give no event; a piece gives one", async () => {
    const events = await parse(`${frame(chunk({ content: "" }))}${frame(chunk({ content: null }))}${frame(chunk({ content: "x" }))}${frame(chunk({}, "stop"))}data: [DONE]\n\n`);
    expect(events.filter((event) => event.type === "text_delta")).toEqual([{ type: "text_delta", delta: "x" }]);
  });
  it("an empty piece of reasoning gives no event either", async () => {
    const events = await parse(`${frame(chunk({ reasoning_content: "" }))}${frame(chunk({}, "stop"))}data: [DONE]\n\n`);
    expect(events.filter((event) => event.type === "provider")).toEqual([]);
  });
});

describe("the end of a stream", () => {
  it("[DONE] ends it: a reply that had no finish reason is complete (text only), and what is said after [DONE] is not read", async () => {
    const events = await parse(`${frame(chunk({ content: "all" }))}data: [DONE]\n\n${frame(chunk({ content: "never read" }))}`);
    expect(events.filter((event) => event.type === "text_delta")).toEqual([{ type: "text_delta", delta: "all" }]);
    expect(events.at(-1)).toEqual({ type: "done", stop: "stop" });
  });
  it("reasoning is text: a number or an object in its place is not reasoning", async () => {
    const events = await parse(
      `${frame(chunk({ reasoning_content: 5 }))}${frame(chunk({ reasoning: { a: 1 } }))}${frame(chunk({ reasoning_text: "think" }))}${frame(chunk({}, "stop"))}data: [DONE]\n\n`,
    );
    expect(events.filter((event) => event.type === "reasoning_delta")).toEqual([{ type: "reasoning_delta", delta: "think" }]);
  });
});

describe("the calls of one reply", () => {
  const call = (index: number, id: string, name: string, args: string) => chunk({ tool_calls: [{ index, id, function: { name, arguments: args } }] });
  it("come out in the order of their index, however they arrived", async () => {
    const events = await parse(`${frame(call(1, "second", "b", "{}"))}${frame(call(0, "first", "a", "{}"))}${frame(chunk({}, "tool_calls"))}data: [DONE]\n\n`);
    expect(events.flatMap((event) => (event.type === "tool_call" ? [event.call.id] : []))).toEqual(["first", "second"]);
  });
  it("arguments that are empty are an empty object, not an invalid call", async () => {
    const events = await parse(`${frame(call(0, "c", "a", ""))}${frame(chunk({}, "tool_calls"))}data: [DONE]\n\n`);
    const found = events.find((event) => event.type === "tool_call");
    expect(found?.type === "tool_call" ? found.call.args : "no call").toEqual({});
  });
  it("a call without an id gets one from its place", async () => {
    const events = await parse(`${frame(chunk({ tool_calls: [{ index: 0, function: { name: "a", arguments: "{}" } }] }))}${frame(chunk({}, "tool_calls"))}data: [DONE]\n\n`);
    expect(events.find((event) => event.type === "tool_call")).toMatchObject({ call: { id: "call_1" } });
  });
  it("a stream that ends without its last frame is a failure of the connection, not a reply", async () => {
    await expect(parse(frame(chunk({ content: "half" })))).rejects.toThrow("the stream ended before the reply was complete");
  });
});
