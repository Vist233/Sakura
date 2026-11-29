// Red tests for broken tool-call arguments (written before the fix; see docs/58).
// Invariant: what goes back on the wire always has arguments that are one JSON object. Upstreams such as GLM refuse
// the whole request otherwise, and because the history is replayed every turn, one bad call breaks the conversation
// for good. (The kernel refuses to run such calls: kernel/test/invalid-calls.test.ts.)
import { describe, expect, it } from "vitest";
import { defaultCompat } from "../src/chat/compat.ts";
import type { Message } from "@sakura/kernel";
import { toWireRequest } from "../src/chat/request.ts";

const compat = { ...defaultCompat, vendor: "test" };
const isPlainObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

describe("A3 wire: what goes back to the provider is always one JSON object per call", () => {
  const message = (args: unknown): Message => ({ role: "assistant", content: [{ type: "tool_call", id: "c1", name: "bash", args }], ts: 1 });
  for (const args of ['{"command":"ls', "{bad", "[1,2]", '"text"', "null", null, 42, [1, 2], "", undefined]) {
    it(`a stored call with arguments ${JSON.stringify(args) ?? "undefined"}`, async () => {
      const wire = await toWireRequest({ system: "s", messages: [{ role: "user", content: [{ type: "text", text: "go" }], ts: 1 }, message(args)], tools: [] }, {
        compat,
        resolveImage: async () => "",
      } as never);
      const assistant = (wire.messages as Array<{ role: string; tool_calls?: Array<{ function: { arguments: string } }> }>).find((entry) => entry.role === "assistant")!;
      const sent = assistant.tool_calls![0]!.function.arguments;
      let parsed: unknown;
      expect(() => (parsed = JSON.parse(sent)), `sent ${sent}`).not.toThrow();
      expect(isPlainObject(parsed), `sent ${sent}`).toBe(true);
    });
  }
});
