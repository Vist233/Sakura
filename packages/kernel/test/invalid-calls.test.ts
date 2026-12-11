// Widening of the broken-arguments fix: whatever client the kernel is given, a call runs only with one JSON
// object as its arguments, and every call in the log ends up with exactly one result.
import { describe, expect, it } from "vitest";
import type { LlmClient, LlmEvent, Message } from "../src/index.ts";
import { createKernel } from "../src/index.ts";
import { createMemoryLog } from "@sakura/session";
import { env, finish, setup, text, textOf, tool } from "./helpers.ts";

function counted(name = "write_file") {
  const state = { runs: 0, args: [] as unknown[] };
  const t = tool(
    name,
    (args) => {
      state.runs++;
      state.args.push(args);
      return { content: text("ok") };
    },
    { effect: "write" },
  );
  return { state, t };
}

/** Every tool call on the log has exactly one result, and every result belongs to a call. */
function pairedCalls(messages: Message[]): { calls: string[]; results: string[] } {
  const calls = messages.flatMap((message) => message.content.flatMap((part) => (part.type === "tool_call" ? [part.id] : [])));
  const results = messages.flatMap((message) => (message.role === "tool" && message.toolCallId ? [message.toolCallId] : []));
  return { calls: calls.sort(), results: results.sort() };
}

/** A client that sends the given events as its first reply and plain text after that. */
function scripted(first: LlmEvent[]): LlmClient & { requests: number } {
  const client = {
    model: { id: "m", contextWindow: 100_000, supportsImages: false },
    requests: 0,
    async *stream() {
      client.requests++;
      if (client.requests === 1) {
        yield* first;
        return;
      }
      yield { type: "text_delta", delta: "done" } as LlmEvent;
      yield { type: "done", stop: "stop" } as LlmEvent;
    },
  };
  return client;
}

async function runWith(client: LlmClient, tools = [counted().t]) {
  const log = createMemoryLog({ now: () => 1 });
  const kernel = createKernel({ llm: client, env, system: "s", tools, compaction: false, now: () => 1 });
  const { result } = await finish(kernel.run(log, "go"));
  return { log, result, messages: await log.project() };
}

describe("a client that sends arguments that are not an object (any client, not only ours)", () => {
  for (const args of ['{"path":"a', "[1,2]", null, 42, [1], '"text"', true]) {
    it(`args ${JSON.stringify(args)}: the tool does not run, the model is told why, the call is stored with empty arguments`, async () => {
      const { state, t } = counted();
      const { kernel, log } = setup({ script: [{ toolCalls: [{ name: "write_file", args, id: "c1" }] }, { text: "done" }], tools: [t] });
      const { result } = await finish(kernel.run(log, "go"));
      expect(result).toMatchObject({ reason: "done" });
      expect(state.runs).toBe(0);
      const messages = await log.project();
      const call = messages.flatMap((message) => message.content).find((part) => part.type === "tool_call");
      expect(call).toMatchObject({ id: "c1", args: {} });
      const answer = messages.find((message) => message.role === "tool")!;
      expect(answer.isError).toBe(true);
      expect(textOf(answer)).toContain("not one valid JSON object");
      // what the model is shown is what it sent, once: a text as it is, anything else as its JSON (not a text of a text)
      const sent = typeof args === "string" ? args : (JSON.stringify(args) ?? String(args));
      expect(textOf(answer)).toContain(`Received: ${JSON.stringify(sent)}.`);
    });
  }

  it("a text of exactly 200 characters is shown whole, without a mark", async () => {
    const { t } = counted();
    const exact = `{"path":"${"a".repeat(191)}`;
    expect(exact.length).toBe(200);
    const { kernel, log } = setup({ script: [{ toolCalls: [{ name: "write_file", args: exact, id: "c1" }] }, { text: "done" }], tools: [t] });
    await finish(kernel.run(log, "go"));
    expect(textOf((await log.project()).find((message) => message.role === "tool")!)).toContain(`Received: ${JSON.stringify(exact)}.`);
  });

  it("a long text of arguments is shown cut after 200 characters, with a mark that it was cut", async () => {
    const { t } = counted();
    const long = `{"path":"${"a".repeat(300)}`;
    const { kernel, log } = setup({ script: [{ toolCalls: [{ name: "write_file", args: long, id: "c1" }] }, { text: "done" }], tools: [t] });
    await finish(kernel.run(log, "go"));
    const answer = (await log.project()).find((message) => message.role === "tool")!;
    expect(textOf(answer)).toContain(`Received: ${JSON.stringify(`${long.slice(0, 200)}…`)}.`);
    expect(textOf(answer)).not.toContain(long.slice(0, 201));
  });
});

describe("several invalid calls next to valid ones in one reply", () => {
  it("valid calls run once each, invalid ones get an error each, and every call has exactly one result", async () => {
    const { state, t } = counted();
    const client = scripted([
      { type: "tool_call", call: { id: "ok1", name: "write_file", args: { path: "a" } } },
      { type: "tool_call", call: { id: "bad1", name: "write_file", args: '{"path":' } },
      { type: "tool_call", call: { id: "ok2", name: "write_file", args: { path: "b" } } },
      { type: "tool_call_truncated", id: "cut1", name: "write_file" },
      { type: "tool_call_truncated", id: "cut2", name: "write_file" },
      { type: "done", stop: "length" },
    ]);
    const { messages, result } = await runWith(client, [t]);
    expect(result).toMatchObject({ reason: "done" });
    expect(state.runs).toBe(2);
    const { calls, results } = pairedCalls(messages);
    expect(results).toEqual(calls);
    expect(calls).toEqual(["bad1", "cut1", "cut2", "ok1", "ok2"]);
  });

  it("a long raw argument text is shown to the model shortened, never whole", async () => {
    const raw = `{"content":"${"x".repeat(5000)}`;
    const client = scripted([
      { type: "tool_call", call: { id: "big", name: "write_file", args: raw } },
      { type: "done", stop: "tool_use" },
    ]);
    const { messages } = await runWith(client);
    const answer = textOf(messages.find((message) => message.role === "tool")!);
    expect(answer.length).toBeLessThan(600);
    expect(answer).toContain("…");
  });

  it("the turn count given to turn.end includes the invalid calls", async () => {
    const counts: number[] = [];
    const client = scripted([
      { type: "tool_call", call: { id: "a", name: "write_file", args: "x" } },
      { type: "tool_call_truncated", id: "b", name: "write_file" },
      { type: "done", stop: "tool_use" },
    ]);
    const log = createMemoryLog({ now: () => 1 });
    const kernel = createKernel({
      llm: client,
      env,
      system: "s",
      tools: [counted().t],
      compaction: false,
      now: () => 1,
      plugins: [{ name: "count", setup: (api) => api.on("turn.end", ({ toolCallCount }) => void counts.push(toolCallCount)) }],
    });
    await finish(kernel.run(log, "go"));
    expect(counts[0]).toBe(2);
  });
});

describe("a restart in the middle of a reply forgets the invalid calls received before it", () => {
  it("only the calls after the restart are recorded", async () => {
    const client = scripted([{ type: "tool_call", call: { id: "before", name: "write_file", args: "x" } }, { type: "restart" }, { type: "text_delta", delta: "fine" }, { type: "done", stop: "stop" }]);
    const { messages } = await runWith(client);
    expect(pairedCalls(messages).calls).toEqual([]);
  });
});

describe("a call that was not run is shown like any other call (live view and replay agree)", () => {
  it("each invalid call gets a tool_start and a tool_end with the error", async () => {
    const client = scripted([
      { type: "tool_call", call: { id: "bad", name: "write_file", args: "x" } },
      { type: "tool_call_truncated", id: "cut", name: "write_file" },
      { type: "done", stop: "length" },
    ]);
    const log = createMemoryLog({ now: () => 1 });
    const kernel = createKernel({ llm: client, env, system: "s", tools: [counted().t], compaction: false, now: () => 1 });
    const { events } = await finish(kernel.run(log, "go"));
    const starts = events.flatMap((event) => (event.type === "tool_start" ? [event.call.id] : []));
    const ends = events.flatMap((event) => (event.type === "tool_end" ? [{ id: event.call.id, isError: event.result.isError }] : []));
    expect(starts).toEqual(["bad", "cut"]);
    expect(ends).toEqual([
      { id: "bad", isError: true },
      { id: "cut", isError: true },
    ]);
  });
});

describe("a tool that returns something that is not a result", () => {
  const INVALID = "The tool finished but returned no usable result. Check the current state before deciding what to do.";
  const cases: Array<[string, unknown, string, boolean | undefined]> = [
    ["a string", "plain text", "plain text", undefined],
    ["nothing", undefined, INVALID, true],
    ["null", null, INVALID, true],
    ["a number", 42, INVALID, true],
    ["an object without content", { note: "x" }, INVALID, true],
    ["content that is not a list", { content: "text" }, INVALID, true],
    ["a list of nothing usable", { content: [null, 7, "x", { type: 5 }, []] }, INVALID, undefined],
    ["a list with some parts usable", { content: [null, { type: "text", text: "kept" }, { type: 5, text: "no" }, "x"] }, "kept", undefined],
    ["a valid result", { content: [{ type: "text", text: "fine" }], isError: true }, "fine", true],
  ];
  for (const [name, returned, expected, isError] of cases) {
    it(`${name}: the call has one result with the usable text, and the run goes on`, async () => {
      const odd = { name: "odd", description: "d", parameters: { type: "object", properties: {} }, effect: "read" as const, execute: async () => returned as never };
      const { kernel, log } = setup({ script: [{ toolCalls: [{ name: "odd", args: {}, id: "c1" }] }, { text: "done" }], tools: [odd] });
      const { result } = await finish(kernel.run(log, "go"));
      expect(result).toMatchObject({ reason: "done" });
      const answers = (await log.project()).filter((message) => message.role === "tool");
      expect(answers.length).toBe(1);
      expect(textOf(answers[0]!)).toBe(expected);
      expect(answers[0]!.isError).toBe(isError);
    });
  }
});
