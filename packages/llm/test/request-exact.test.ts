// Exact details of the request that goes to the provider: the size of an image, a message without calls, one result for one call, the note about an attached image.
import { describe, expect, it } from "vitest";
import type { Content, LlmRequest, Message } from "@sakura/kernel";
import { createChatClient } from "../src/index.ts";
import { pairToolResults } from "../src/chat/request.ts";
import { chunk, sse, streamResponse } from "./helpers.ts";

const image = (ref: string): Content => ({ type: "image", mediaType: "image/png", ref });
const withImages = (content: Content[], role: "user" | "tool" = "user"): LlmRequest => ({
  system: "s",
  messages: [
    { role: "user", content: [{ type: "text", text: "look" }], ts: 1 },
    ...(role === "tool"
      ? [
          { role: "assistant" as const, content: [{ type: "tool_call" as const, id: "t", name: "read", args: {} }], ts: 2 },
          { role: "tool" as const, content, ts: 2, toolCallId: "t", toolName: "read" },
        ]
      : [{ role: "user" as const, content, ts: 2 }]),
  ],
  tools: [],
});

async function wireOf(request: LlmRequest, extra: Record<string, unknown> = {}): Promise<{ messages: Array<Record<string, unknown>> }> {
  const bodies: string[] = [];
  const fake: typeof fetch = async (_url, init) => {
    bodies.push(String(init?.body));
    return streamResponse([sse(chunk({ content: "ok" }), chunk({}, "stop"), "[DONE]")]);
  };
  const client = createChatClient({
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    model: "m",
    contextWindow: 1000,
    fetch: fake,
    retry: { sleep: async () => undefined, random: () => 0 },
    ...extra,
  });
  for await (const _event of client.stream(request, new AbortController().signal)) void _event;
  return JSON.parse(bodies[0]!);
}

describe("the size of an image that may be sent (the bytes after the base64 is decoded, not the characters)", () => {
  const compat = { images: true, imageFormats: ["image/png"], imageMaxBytes: 6 };
  const resolveTo = (url: string) => ({ compat, resolveImage: async () => url }) as never;
  it("8 characters of base64 are 6 bytes: allowed when 6 is the limit", async () => {
    const wire = await wireOf(withImages([image("a.png")]), resolveTo("data:image/png;base64,AAAAAAAA"));
    expect(JSON.stringify(wire)).toContain("image_url");
  });
  it("the size is counted from the characters after the comma: 13 characters are 9.75 bytes (too many for 9), 12 are 9 bytes (too many for 8, as many as 9)", async () => {
    const sentWith = async (limit: number, characters: number) =>
      JSON.stringify(
        await wireOf(withImages([image("a.png")]), {
          compat: { images: true, imageFormats: ["image/png"], imageMaxBytes: limit },
          resolveImage: async () => `data:image/png;base64,${"A".repeat(characters)}`,
        } as never),
      ).includes("image_url");
    expect(await sentWith(9, 12)).toBe(true);
    expect(await sentWith(9, 13)).toBe(false);
    expect(await sentWith(8, 12)).toBe(false);
  });
  it("12 characters are 9 bytes: not sent, and the model is told in words", async () => {
    const wire = await wireOf(withImages([image("a.png")]), resolveTo("data:image/png;base64,AAAAAAAAAAAA"));
    expect(JSON.stringify(wire)).not.toContain("image_url");
    expect(JSON.stringify(wire)).toContain("not sent");
  });
});

describe("a message of the assistant that made no calls", () => {
  it("goes out without a list of calls (providers refuse an empty one)", async () => {
    const request: LlmRequest = {
      system: "s",
      tools: [],
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }], ts: 1 },
        { role: "assistant", content: [{ type: "text", text: "hello" }], ts: 2 },
        { role: "user", content: [{ type: "text", text: "again" }], ts: 3 },
      ],
    };
    const wire = await wireOf(request);
    const assistant = wire.messages.find((message) => message.role === "assistant")!;
    expect("tool_calls" in assistant).toBe(false);
  });
});

describe("one result for one call", () => {
  const call = (id: string): Message => ({ role: "assistant", content: [{ type: "tool_call", id, name: "t", args: {} }], ts: 1 });
  const result = (id: string, text: string): Message => ({ role: "tool", toolCallId: id, toolName: "t", content: [{ type: "text", text }], ts: 1 });
  const texts = (messages: Message[]) =>
    messages.map((message) => (message.role === "tool" ? `${message.toolCallId}=${message.content.map((part) => (part.type === "text" ? part.text : "")).join("")}` : message.role));

  it("of two results for the same call the first stays; a result for a call that is not there is dropped", () => {
    const out = pairToolResults([call("a"), result("a", "first"), result("a", "second"), result("z", "stranger")]);
    expect(texts(out)).toEqual(["assistant", "a=first"]);
  });
});

describe("the note about an image that is attached to a tool result", () => {
  it("says so when an image was attached, and does not say so when none could be (only the reason is told)", async () => {
    const attached = await wireOf(withImages([image("a.png")], "tool"), { resolveImage: async () => "data:image/png;base64,AAAA" });
    expect(JSON.stringify(attached)).toContain("(see attached image)");
    const none = await wireOf(withImages([image("a.png")], "tool"), {
      resolveImage: async () => {
        throw new Error("gone");
      },
    });
    expect(JSON.stringify(none)).toContain("could not be read");
    expect(JSON.stringify(none)).not.toContain("(see attached image)");
  });
});
