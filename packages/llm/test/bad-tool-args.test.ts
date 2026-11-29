// Red tests for broken tool-call arguments (written before the fix; see docs bug record).
// Invariant: a tool call that leaves the stream parser, or goes back on the wire, always has
// arguments that are one JSON object. Upstreams such as GLM refuse the whole request otherwise,
// and because the history is replayed every turn, one bad call breaks the conversation for good.
import { describe, expect, it } from "vitest";
import type { LlmEvent, Message } from "@sakura/kernel";
import { createRng } from "@sakura/testing";
import { defaultCompat } from "../src/chat/compat.ts";
import { toWireRequest } from "../src/chat/request.ts";
import { parseChatStream } from "../src/chat/stream.ts";
import { bytesStream, chunk, collect, sse } from "./helpers.ts";

const compat = { ...defaultCompat, vendor: "test" };
const parse = (pieces: Array<string | Uint8Array>) => collect(parseChatStream(bytesStream(pieces), compat));
const isPlainObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
const callsOf = (events: LlmEvent[]) => events.flatMap((event) => (event.type === "tool_call" ? [event.call] : []));

/** One tool call whose argument text arrives in the given pieces, ending with the given finish reason. */
function oneCall(pieces: string[], finish: string, name = "bash") {
  return [
    sse(
      chunk({ tool_calls: [{ index: 0, id: "c1", function: { name, arguments: "" } }] }),
      ...pieces.map((piece) => chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] })),
      chunk({}, finish),
      "[DONE]",
    ),
  ];
}

const VALID = '{"command":"ls -la /tmp && cat notes/glm-5.3.md","timeout":120}';

describe("A1 stream: a call whose arguments are not one JSON object never leaves the parser as a call to run", () => {
  const cases: Array<[string, string[], string]> = [
    ["half the object, reply says tool_calls", ['{"command":"ls', " -la"], "tool_calls"],
    ["half the object, reply says stop", ['{"command":"ls'], "stop"],
    ["a replacement character inside the structure (seen: g�lm-5.3.md)", ['{"command":"ls"�,"timeout":1}'], "tool_calls"],
    ["a doubled piece (seen: Cached292191926)", ['{"command":"ls"', '{"command":"ls"', "}"], "tool_calls"],
    ["valid JSON but an array", ["[1,2]"], "tool_calls"],
    ["valid JSON but a string", ['"ls -la"'], "tool_calls"],
    ["valid JSON but null", ["null"], "tool_calls"],
    ["valid JSON but a number", ["42"], "tool_calls"],
  ];
  for (const [label, pieces, finish] of cases) {
    it(label, async () => {
      const events = await parse(oneCall(pieces, finish));
      for (const call of callsOf(events)) expect(isPlainObject(call.args), `args was ${JSON.stringify(call.args)}`).toBe(true);
    });
  }

  it("two calls without an index are not glued into one argument string", async () => {
    const events = await parse([
      sse(
        chunk({ tool_calls: [{ id: "a", function: { name: "read", arguments: '{"path":"a"}' } }] }),
        chunk({ tool_calls: [{ id: "b", function: { name: "read", arguments: '{"path":"b"}' } }] }),
        chunk({}, "tool_calls"),
        "[DONE]",
      ),
    ]);
    expect(callsOf(events)).toEqual([
      { id: "a", name: "read", args: { path: "a" } },
      { id: "b", name: "read", args: { path: "b" } },
    ]);
  });

  it("without an index, the pieces of one call (id only on the first) still form one call", async () => {
    const events = await parse([
      sse(chunk({ tool_calls: [{ id: "a", function: { name: "read", arguments: '{"pa' } }] }), chunk({ tool_calls: [{ function: { arguments: 'th":"x"}' } }] }), chunk({}, "tool_calls"), "[DONE]"),
    ]);
    expect(callsOf(events)).toEqual([{ id: "a", name: "read", args: { path: "x" } }]);
  });

  for (const seed of Array.from({ length: 40 }, (_, index) => index + 1)) {
    it(`random damage to the argument text (seed ${seed})`, async () => {
      const rng = createRng(seed);
      let text = VALID;
      const damage = rng.int(0, 2);
      const at = rng.int(1, text.length - 2);
      if (damage === 0)
        text = text.slice(0, at); // cut short
      else if (damage === 1)
        text = `${text.slice(0, at)}�${text.slice(at)}`; // a broken character
      else text = `${text.slice(0, at)}${text.slice(at - 1)}`; // a repeated character
      const cuts = Array.from({ length: rng.int(1, 6) }, () => rng.int(1, text.length - 1)).sort((a, b) => a - b);
      const pieces = [0, ...cuts, text.length].slice(0, -1).map((start, index, all) => text.slice(start, [...all.slice(1), text.length][index]));
      const events = await parse(oneCall(pieces, "tool_calls"));
      for (const call of callsOf(events)) expect(isPlainObject(call.args), `args was ${JSON.stringify(call.args)}`).toBe(true);
    });
  }
});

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
