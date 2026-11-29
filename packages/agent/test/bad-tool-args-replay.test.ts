// Red test for the stuck-thread bug: one tool call with broken arguments is stored, replayed on every
// later request, and an upstream that validates arguments (GLM does) refuses every request after it.
// Real kernel + real chat client + memory log; only fetch is faked, as an upstream with GLM's check.
import { describe, expect, it } from "vitest";
import { createKernel } from "@sakura/kernel";
import type { Log, Tool } from "@sakura/kernel";
import { createChatClient } from "@sakura/llm";
import { createMemoryLog } from "@sakura/session";

const encoder = new TextEncoder();
const sse = (...chunks: unknown[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("");
const delta = (value: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
const stream = (body: string) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    }),
    { status: 200 },
  );

/** The upstream's check, as reported: every tool_calls[].function.arguments must be a JSON object string. */
function invalidArguments(body: { messages: Array<{ tool_calls?: Array<{ function: { arguments: string } }> }> }): string | undefined {
  for (const [index, message] of body.messages.entries()) {
    for (const call of message.tool_calls ?? []) {
      try {
        const value = JSON.parse(call.function.arguments);
        if (typeof value !== "object" || value === null || Array.isArray(value)) return `messages[${index}] arguments is not an object`;
      } catch {
        return `Validation: messages[${index}].tool_calls[0].function.arguments must be a valid JSON object string`;
      }
    }
  }
  return undefined;
}

/** First reply: one call with broken arguments. Every later reply: plain text. Refuses like the upstream does. */
function upstream(firstReply: string | undefined) {
  const bodies: unknown[] = [];
  let replies = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String((init as RequestInit).body));
    bodies.push(body);
    const problem = invalidArguments(body);
    if (problem) return new Response(JSON.stringify({ error: { message: problem, type: "invalid_request_error" } }), { status: 400 });
    replies++;
    if (replies === 1 && firstReply !== undefined) {
      return stream(sse(delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: firstReply } }] }), delta({}, "tool_calls"), "[DONE]"));
    }
    return stream(sse(delta({ content: "ok" }), delta({}, "stop"), "[DONE]"));
  };
  return { bodies, fetchImpl };
}

const bash: Tool = {
  name: "bash",
  description: "run",
  parameters: { type: "object", properties: { command: { type: "string" } } },
  effect: "write",
  execute: async (args) => {
    if (typeof args !== "object" || args === null) throw new Error("Arguments must be an object.");
    return { content: [{ type: "text", text: "ran" }] };
  },
};

function kernelWith(fetchImpl: typeof fetch) {
  const llm = createChatClient({ baseUrl: "https://upstream.test/v1", apiKey: "k", model: "m", contextWindow: 100_000, fetch: fetchImpl, retry: { sleep: async () => undefined, random: () => 0 } });
  const env = { cwd: "/w", resolve: (path: string) => path, dispose: async () => undefined } as never;
  return createKernel({ llm, env, system: "s", tools: [bash], compaction: false, now: () => 1 });
}

async function runTo(kernel: ReturnType<typeof kernelWith>, log: Log, input: string) {
  const handle = kernel.run(log, input);
  for await (const _event of handle.events) void _event;
  return handle.result;
}

describe("A2 replay: one broken call does not break every later request", () => {
  for (const [label, broken] of [
    ["cut short", '{"command":"ls -la /tmp'],
    ["a broken character in the structure", '{"command":"ls"�}'],
    ["an array instead of an object", "[1]"],
  ] as const) {
    it(`${label}: this run and the next one both finish`, async () => {
      const { fetchImpl } = upstream(broken);
      const kernel = kernelWith(fetchImpl);
      const log = createMemoryLog();
      const first = await runTo(kernel, log, "first");
      expect(first, JSON.stringify(first)).toMatchObject({ reason: "done" });
      expect(await runTo(kernel, log, "second")).toMatchObject({ reason: "done" });
    });
  }

  it("a conversation already broken on disk (bad call stored by an older version) recovers", async () => {
    const log = createMemoryLog();
    await log.append({ type: "message", message: { role: "user", content: [{ type: "text", text: "earlier" }], ts: 1 } });
    await log.append({ type: "message", message: { role: "assistant", content: [{ type: "tool_call", id: "old", name: "bash", args: '{"command":"ls' }], ts: 1 } });
    await log.append({
      type: "message",
      message: { role: "tool", toolCallId: "old", toolName: "bash", content: [{ type: "text", text: "Arguments must be an object." }], isError: true, ts: 1 },
    });
    const { fetchImpl } = upstream(undefined);
    expect(await runTo(kernelWith(fetchImpl), log, "go on")).toMatchObject({ reason: "done" });
  });
});
