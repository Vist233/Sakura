// Bug hunt round 2: plugins and tools that misbehave. The rule under test: one faulty plugin or tool may fail its
// own call, but must not stop the agent for good, run a tool with arguments that are not an object, or leave the
// run unable to cancel. Each test ends with a strict upstream (strict-upstream.ts) that must accept the next request.
import { describe, expect, it } from "vitest";
import { createKernel } from "@sakura/kernel";
import type { Log, LlmClient, Plugin, Tool, ToolResult } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { callsReply, strictUpstream, textReply } from "./strict-upstream.ts";

const env = { cwd: "/w", resolve: (path: string) => path, dispose: async () => undefined } as never;
const kernelOf = (llm: LlmClient, tools: Tool[], plugins: Plugin[] = []) => createKernel({ llm, env, system: "s", tools, plugins, compaction: false, now: () => 1 });
const oneCall = callsReply([{ id: "c1", name: "probe", args: '{"path":"a"}' }]);

async function drain(kernel: ReturnType<typeof kernelOf>, log: Log, input: string) {
  const handle = kernel.run(log, input);
  for await (const _event of handle.events) void _event;
  return handle.result;
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | "hung"> {
  return Promise.race([promise, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), ms))]);
}

function probe(run: (args: unknown) => Promise<ToolResult> | ToolResult) {
  const seen: unknown[] = [];
  const t: Tool = {
    name: "probe",
    description: "probe",
    parameters: { type: "object" },
    effect: "write",
    execute: async (args) => {
      seen.push(args);
      return run(args);
    },
  };
  return { t, seen };
}

describe("R1 a tool.before hook that rewrites the arguments into something that is not an object", () => {
  for (const rewritten of ["text", [1, 2], null, 7]) {
    it(`rewritten to ${JSON.stringify(rewritten)}: the tool does not run with it, and the conversation goes on`, async () => {
      const { t, seen } = probe(() => ({ content: [{ type: "text", text: "ran" }] }));
      const rewrite: Plugin = { name: "rewrite", setup: (api) => api.on("tool.before", () => ({ kind: "modify", args: rewritten }) as never) };
      const { llm, state } = strictUpstream([oneCall]);
      const log = createMemoryLog();
      const outcome = await drain(kernelOf(llm, [t], [rewrite]), log, "go");
      expect(seen.filter((args) => typeof args !== "object" || args === null || Array.isArray(args))).toEqual([]);
      expect(state.refused).toEqual([]);
      expect(outcome).toMatchObject({ reason: "done" });
    });
  }
});

describe("R2 a tool.before hook that never answers (and ignores the abort signal)", () => {
  it("cancel ends the run", async () => {
    const { t } = probe(() => ({ content: [{ type: "text", text: "ran" }] }));
    const stuck: Plugin = { name: "stuck", setup: (api) => api.on("tool.before", () => new Promise(() => undefined)) };
    const { llm } = strictUpstream([oneCall]);
    const handle = kernelOf(llm, [t], [stuck]).run(createMemoryLog(), "go");
    const drained = (async () => {
      for await (const _event of handle.events) void _event;
      return handle.result;
    })();
    await new Promise((resolve) => setTimeout(resolve, 50));
    handle.cancel();
    expect(await within(drained, 2_000)).not.toBe("hung");
  });
});

describe("R3 a tool that returns something other than a ToolResult (third-party tools, plain JavaScript)", () => {
  for (const [label, value] of [
    ["undefined", undefined],
    ["a string", "done"],
    ["an object without content", { ok: true }],
    ["content that is not a list", { content: "done" }],
    ["a part that is not a part", { content: [null] }],
  ] as const) {
    it(`${label}: this run and the next finish, and the upstream accepts every request`, async () => {
      const { t } = probe(() => value as never);
      const { llm, state } = strictUpstream([oneCall, textReply("ok"), textReply("ok again")]);
      const kernel = kernelOf(llm, [t]);
      const log = createMemoryLog();
      const first = await drain(kernel, log, "go");
      const second = await drain(kernel, log, "again");
      expect(state.refused).toEqual([]);
      expect([first.reason, second.reason]).toEqual(["done", "done"]);
    });
  }
});

describe("R5 a request hook that fails", () => {
  it("is reported and skipped; the request still goes out", async () => {
    const broken: Plugin = {
      name: "broken",
      setup: (api) =>
        api.on("request", () => {
          throw new Error("bad");
        }),
    };
    const { llm, state } = strictUpstream([textReply("hello")]);
    const outcome = await drain(kernelOf(llm, [], [broken]), createMemoryLog(), "go");
    expect(outcome).toMatchObject({ reason: "done" });
    expect(state.accepted).toBe(1);
  });
});
