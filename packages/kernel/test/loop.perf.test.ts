// Speed and memory of the loop over a long conversation: a scripted model asks for a tool 1,500 times, with real kernel and memory log. Budgets are about ten times
// what a quiet machine measured. `npm run test:perf`.
import { describe, expect, it } from "vitest";
import { createMemoryLog } from "@sakura/session";
import { createFauxClient } from "@sakura/testing";
import { createKernel } from "../src/index.ts";
import type { Tool } from "../src/index.ts";
import { env, text } from "./helpers.ts";

const heapMb = (): number => {
  (globalThis as { gc?: () => void }).gc?.();
  return process.memoryUsage().heapUsed / 1_048_576;
};

const echo: Tool = {
  name: "echo",
  description: "echo",
  parameters: { type: "object", properties: { n: { type: "number" } } },
  effect: "read",
  execute: async (args) => ({ content: text(`echo ${(args as { n: number }).n} ${"x".repeat(200)}`) }),
};

async function conversation(turns: number): Promise<{ seconds: number; heapGrowthMb: number; messages: number }> {
  const script = Array.from({ length: turns }, (_, n) => ({ toolCalls: [{ name: "echo", args: { n }, id: `c${n}` }] }));
  const llm = createFauxClient([...script, { text: "done" }], { contextWindow: 10_000_000 });
  const log = createMemoryLog();
  const kernel = createKernel({ llm, env, system: "s", tools: [echo], compaction: false, maxTurns: turns + 10 } as never);
  const before = heapMb();
  const started = performance.now();
  const handle = kernel.run(log, "go");
  for await (const _event of handle.events) void _event;
  const result = await handle.result;
  expect(result.reason).toBe("done");
  const seconds = (performance.now() - started) / 1000;
  return { seconds, heapGrowthMb: heapMb() - before, messages: (await log.project()).length };
}

describe("the loop over a long conversation", () => {
  it("1,500 tool calls run in a reasonable time, and what stays in memory is the conversation itself (a few KB for each turn), not more", async () => {
    const { seconds, heapGrowthMb, messages } = await conversation(1500);
    if (process.env.PERF_REPORT) console.log(`PERF 1,500 turns: ${seconds.toFixed(2)} s, heap ${heapGrowthMb.toFixed(1)} MB (${((heapGrowthMb / 1500) * 1024).toFixed(1)} KB a turn)`);
    expect(messages).toBeGreaterThan(3000);
    expect(seconds, `${seconds.toFixed(1)} s`).toBeLessThan(60);
    expect(heapGrowthMb / 1500, `${heapGrowthMb.toFixed(1)} MB for 1,500 turns`).toBeLessThan(0.1); // under 100 KB a turn
  });

  it("a turn at the end of the conversation costs about what a turn at the start costs (nothing is quadratic)", async () => {
    const small = await conversation(300);
    const large = await conversation(1200);
    const perSmall = small.seconds / 300;
    const perLarge = large.seconds / 1200;
    if (process.env.PERF_REPORT) console.log(`PERF per turn: ${(perSmall * 1000).toFixed(2)} ms at 300, ${(perLarge * 1000).toFixed(2)} ms at 1,200`);
    expect(perLarge, `${(perSmall * 1000).toFixed(1)} ms a turn at 300 turns, ${(perLarge * 1000).toFixed(1)} ms at 1,200`).toBeLessThan(perSmall * 6 + 0.005);
  });
});
