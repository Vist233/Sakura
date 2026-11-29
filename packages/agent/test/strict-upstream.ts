// A fake Chat Completions upstream as strict as the real ones (OpenAI, DeepSeek, GLM): it refuses a request whose
// history breaks a rule those providers enforce, with status 400, and otherwise answers from a script of replies.
import { createChatClient } from "@sakura/llm";

type WireMessage = { role: string; content?: unknown; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; tool_call_id?: string };

/** The first rule the messages break, or undefined. */
export function strictProblem(messages: WireMessage[]): string | undefined {
  for (const [index, message] of messages.entries()) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      const ids = message.tool_calls.map((call) => call.id);
      if (new Set(ids).size !== ids.length) return `messages[${index}]: duplicate tool_call ids ${ids.join(",")}`;
      for (const call of message.tool_calls) {
        try {
          const value = JSON.parse(call.function.arguments);
          if (typeof value !== "object" || value === null || Array.isArray(value)) return `messages[${index}]: arguments must be a JSON object`;
        } catch {
          return `messages[${index}].tool_calls.function.arguments must be a valid JSON object string`;
        }
      }
      const answered = new Set<string>();
      let next = index + 1;
      while (messages[next]?.role === "tool") answered.add(messages[next++]!.tool_call_id ?? "");
      const missing = ids.filter((id) => !answered.has(id));
      if (missing.length > 0) return `messages[${index}]: an assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id' (missing ${missing.join(",")})`;
    }
    if (message.role === "tool") {
      let owner = index - 1;
      while (messages[owner]?.role === "tool") owner--;
      const calls = messages[owner]?.tool_calls?.map((call) => call.id) ?? [];
      if (!calls.includes(message.tool_call_id ?? "")) return `messages[${index}]: tool message does not answer a call of the preceding assistant message`;
    }
  }
  return undefined;
}

export interface UpstreamReply {
  /** Raw SSE text of the reply. */
  sse: string;
}

const encoder = new TextEncoder();
export const sseOf = (...chunks: unknown[]) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("");
export const delta = (value: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
export const textReply = (text = "ok") => sseOf(delta({ content: text }), delta({}, "stop"), "[DONE]");
/** A reply with tool calls; `id: undefined` leaves the id out, as some providers do. */
export const callsReply = (calls: Array<{ id?: string; name: string; args: string; index?: number }>, finish = "tool_calls") =>
  sseOf(
    ...calls.map((call, position) =>
      delta({ tool_calls: [{ index: call.index ?? position, ...(call.id !== undefined ? { id: call.id } : {}), type: "function", function: { name: call.name, arguments: call.args } }] }),
    ),
    delta({}, finish),
    "[DONE]",
  );

/** A strict upstream answering from `script` (one SSE text per accepted request; plain text when it runs out). */
export function strictUpstream(script: string[] | ((accepted: number) => string)) {
  const state = { accepted: 0, refused: [] as string[], bodies: [] as unknown[] };
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String((init as RequestInit).body)) as { messages: WireMessage[] };
    state.bodies.push(body);
    const problem = strictProblem(body.messages);
    if (problem) {
      state.refused.push(problem);
      return new Response(JSON.stringify({ error: { message: problem, type: "invalid_request_error" } }), { status: 400 });
    }
    const text = typeof script === "function" ? script(state.accepted) : (script[state.accepted] ?? textReply());
    state.accepted++;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(text));
          controller.close();
        },
      }),
      { status: 200 },
    );
  };
  const llm = createChatClient({ baseUrl: "https://upstream.test/v1", apiKey: "k", model: "m", contextWindow: 1_000_000, fetch: fetchImpl, retry: { sleep: async () => undefined, random: () => 0 } });
  return { llm, state };
}
