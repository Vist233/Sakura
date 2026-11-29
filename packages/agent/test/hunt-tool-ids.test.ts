// Bug hunt: tool call ids. Providers that send no id get `call_1`, `call_2`, ... in every reply, so the same id
// appears in many turns; the kernel pairs calls and results by id. Every test ends with a strict upstream
// (strict-upstream.ts) that must accept the next request: a history it refuses makes the conversation unusable.
import { describe, expect, it } from "vitest";
import { createKernel } from "@sakura/kernel";
import type { Log, LlmClient, Plugin, Tool } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { callsReply, delta, sseOf, strictUpstream, textReply } from "./strict-upstream.ts";

const env = { cwd: "/w", resolve: (path: string) => path, dispose: async () => undefined } as never;

function writeTool(onRun?: (count: number, signal: AbortSignal) => Promise<void>) {
  const state = { runs: 0 };
  const t: Tool = {
    name: "write_file",
    description: "write",
    parameters: { type: "object" },
    effect: "write",
    execute: async (_args, context) => {
      state.runs++;
      await onRun?.(state.runs, context.signal);
      return { content: [{ type: "text", text: "written" }] };
    },
  };
  return { state, t };
}

const kernelOf = (llm: LlmClient, tools: Tool[], plugins: Plugin[] = []) => createKernel({ llm, env, system: "s", tools, plugins, compaction: false, now: () => 1 });

async function drain(kernel: ReturnType<typeof kernelOf>, log: Log, input: string) {
  const handle = kernel.run(log, input);
  for await (const _event of handle.events) void _event;
  return handle.result;
}

const twoCallsNoIds = callsReply([
  { name: "write_file", args: '{"path":"a"}' },
  { name: "write_file", args: '{"path":"b"}' },
]);

describe("H1 ids repeated across turns, then a cancel in the middle of a reply", () => {
  it("the next request is still accepted", async () => {
    // turn 1: two calls (call_1, call_2) run; reply; turn 2 (second run): two calls again with the same ids, cancelled during the first
    const { llm, state } = strictUpstream([twoCallsNoIds, textReply("first done"), twoCallsNoIds]);
    let release: (() => void) | undefined;
    const started = new Promise<void>((resolve) => (release = resolve));
    const { t } = writeTool(async (count, signal) => {
      if (count !== 3) return;
      release!();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    });
    const kernel = kernelOf(llm, [t]);
    const log = createMemoryLog();
    expect(await drain(kernel, log, "one")).toMatchObject({ reason: "done" });
    const handle = kernel.run(log, "two");
    const draining = (async () => {
      for await (const _event of handle.events) void _event;
    })();
    await started;
    handle.cancel();
    await draining;
    expect(await handle.result).toMatchObject({ reason: "cancelled" });
    const third = await drain(kernel, log, "three");
    expect(state.refused).toEqual([]);
    expect(third).toMatchObject({ reason: "done" });
  });
});

describe("H2 ids repeated across turns, then a crash before the calls of the last reply ran", () => {
  it("after the restart, the unanswered calls are recovered and the next request is accepted", async () => {
    const log = createMemoryLog();
    const user = (text: string) => ({ type: "message" as const, message: { role: "user" as const, content: [{ type: "text" as const, text }], ts: 1 } });
    const calls = (ids: string[]) => ({
      type: "message" as const,
      message: { role: "assistant" as const, content: ids.map((id) => ({ type: "tool_call" as const, id, name: "write_file", args: { path: id } })), ts: 1 },
    });
    const result = (id: string) => ({
      type: "message" as const,
      message: { role: "tool" as const, toolCallId: id, toolName: "write_file", content: [{ type: "text" as const, text: "written" }], ts: 1 },
    });
    await log.append(user("one"));
    await log.append(calls(["call_1", "call_2"]));
    await log.append(result("call_1"));
    await log.append(result("call_2"));
    await log.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "first done" }], ts: 1 } });
    await log.append(user("two"));
    await log.append(calls(["call_1", "call_2"])); // the process died here, before either call ran
    const { llm, state } = strictUpstream([]);
    const { t, state: runs } = writeTool();
    const outcome = await drain(kernelOf(llm, [t]), log, "three");
    expect(state.refused).toEqual([]);
    expect(outcome).toMatchObject({ reason: "done" });
    expect(runs.runs).toBe(2);
  });
});

describe("H3 a reply that gives two calls the same id", () => {
  it("both calls run once, and the next request is accepted", async () => {
    const same = callsReply([
      { id: "call_0", name: "write_file", args: '{"path":"a"}' },
      { id: "call_0", name: "write_file", args: '{"path":"b"}' },
    ]);
    const { llm, state } = strictUpstream([same]);
    const { t, state: runs } = writeTool();
    const log = createMemoryLog();
    const outcome = await drain(kernelOf(llm, [t]), log, "go");
    expect(state.refused).toEqual([]);
    expect(outcome).toMatchObject({ reason: "done" });
    expect(runs.runs).toBe(2);
  });
});

describe("H4 a provider that repeats the whole function name in every piece", () => {
  it("the call is made to the tool named once", async () => {
    const repeated = sseOf(
      delta({ tool_calls: [{ index: 0, id: "a", function: { name: "write_file", arguments: '{"pa' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: "write_file", arguments: 'th":"x"}' } }] }),
      delta({}, "tool_calls"),
      "[DONE]",
    );
    const { llm } = strictUpstream([repeated]);
    const { t, state: runs } = writeTool();
    const log = createMemoryLog();
    await drain(kernelOf(llm, [t]), log, "go");
    expect(runs.runs).toBe(1);
  });
});

describe("H5 ids are unique in the conversation, whatever the provider sends", () => {
  it("three replies without ids give six distinct ids in the log (plugins key saved output and reviews by id)", async () => {
    const { llm } = strictUpstream([twoCallsNoIds, twoCallsNoIds, twoCallsNoIds]);
    const { t } = writeTool();
    const log = createMemoryLog();
    await drain(kernelOf(llm, [t]), log, "go");
    const ids = (await log.project()).flatMap((message) => message.content.flatMap((part) => (part.type === "tool_call" ? [part.id] : [])));
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });
});

describe("H6 a conversation already broken on disk by repeated ids (written by 0.5.7) recovers", () => {
  it("a call left without a result in an earlier turn does not make every later request fail", async () => {
    const log = createMemoryLog();
    const user = (text: string) => ({ type: "message" as const, message: { role: "user" as const, content: [{ type: "text" as const, text }], ts: 1 } });
    const assistantCalls = (ids: string[]) => ({
      type: "message" as const,
      message: { role: "assistant" as const, content: ids.map((id) => ({ type: "tool_call" as const, id, name: "write_file", args: { path: id } })), ts: 1 },
    });
    const result = (id: string) => ({
      type: "message" as const,
      message: { role: "tool" as const, toolCallId: id, toolName: "write_file", content: [{ type: "text" as const, text: "written" }], ts: 1 },
    });
    await log.append(user("one"));
    await log.append(assistantCalls(["call_1", "call_2"]));
    await log.append(result("call_1"));
    await log.append(result("call_2"));
    await log.append(user("two"));
    await log.append(assistantCalls(["call_1", "call_2"]));
    await log.append(result("call_1")); // cancelled here: call_2 never got a result (C1)
    await log.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "[The user interrupted this request before it was answered.]" }], ts: 1 } });
    const { llm, state } = strictUpstream([]);
    const outcome = await drain(kernelOf(llm, [writeTool().t]), log, "three");
    expect(state.refused).toEqual([]);
    expect(outcome).toMatchObject({ reason: "done" });
  });
});
