// Light stress (soak) for tool calls under a faulty provider and faulty plugins. Off by default:
//   SAKURA_SOAK=1 npx vitest run packages/agent/test/soak-tool-calls.test.ts
//   SAKURA_SOAK_CONVERSATIONS=500 SAKURA_SOAK_SEED=7 ... for a longer or different run
//   SAKURA_SOAK_COMPACT=1 ... a small window and long tool output, so the history is compacted again and again
// Real kernel + real chat client + memory logs; fetch is a fake upstream that refuses invalid arguments (as GLM does)
// and whose replies carry random damage: cut, broken characters, doubled pieces, arrays, missing indexes, random
// chunk boundaries, calls without ids or with one id twice. Plugins that fail after next(), call next() twice, and emit
// from the event hook run alongside; some runs are cancelled while a tool runs; a check sometimes rewrites the arguments
// into something that is not an object, and the tool sometimes returns something that is not a result.
// Invariants, checked for every conversation:
//   I1 the upstream (strict-upstream.ts rules: arguments, ids, pairing) never refuses a request
//   I2 no tool call runs more than once
//   I3 every tool call in the log has exactly one result
//   I4 every run ends with "done" (or "cancelled" when it was cancelled) within its time bound
//   I5 call ids are unique in the conversation
import { describe, expect, it } from "vitest";
import { createKernel } from "@sakura/kernel";
import type { Event, Message, Plugin, Tool } from "@sakura/kernel";
import { createChatClient } from "@sakura/llm";
import { createMemoryLog } from "@sakura/session";
import { createRng } from "@sakura/testing";
import type { Rng } from "@sakura/testing";
import { strictProblem } from "./strict-upstream.ts";

const enabled = process.env.SAKURA_SOAK === "1";
const CONVERSATIONS = Number(process.env.SAKURA_SOAK_CONVERSATIONS ?? 200);
const SEED = Number(process.env.SAKURA_SOAK_SEED ?? 1);
const PARALLEL = 10;
const RUNS_PER_CONVERSATION = 3;
const RUN_TIMEOUT_MS = 10_000;
const COMPACT = process.env.SAKURA_SOAK_COMPACT === "1";

const encoder = new TextEncoder();
const delta = (value: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });

function damage(rng: Rng, text: string): string {
  const at = rng.int(1, Math.max(1, text.length - 2));
  switch (rng.int(0, 4)) {
    case 0:
      return text.slice(0, at);
    case 1:
      return `${text.slice(0, at)}�${text.slice(at)}`;
    case 2:
      return `${text.slice(0, at)}${text}`;
    case 3:
      return "[1,2]";
    default:
      return rng.pick(["null", "42", '"text"']);
  }
}

/** One reply of the fake upstream: some text, or calls (some damaged), split at random byte boundaries. */
function reply(rng: Rng, callBase: string): Uint8Array[] {
  const chunks: unknown[] = [];
  if (rng.chance(0.3)) {
    chunks.push(delta({ content: "all done" }), delta({}, "stop"));
  } else {
    const calls = rng.int(1, 3);
    const indexed = rng.chance(0.7);
    const ids = rng.pick(["given", "given", "missing", "same"] as const);
    for (let n = 0; n < calls; n++) {
      const valid = JSON.stringify({ path: `${callBase}-${n}`, content: "x".repeat(rng.int(0, 40)) });
      const args = rng.chance(0.5) ? damage(rng, valid) : valid;
      const pieces = Math.min(args.length, rng.int(1, 4));
      const size = Math.ceil(args.length / Math.max(1, pieces));
      for (let start = 0, first = true; start < Math.max(1, args.length); start += size, first = false) {
        const piece: Record<string, unknown> = { function: { arguments: args.slice(start, start + size), ...(first ? { name: "write_file" } : {}) } };
        if (first && ids === "given") piece.id = `${callBase}-${n}`;
        if (first && ids === "same") piece.id = "call_0";
        if (indexed) piece.index = n;
        chunks.push(delta({ tool_calls: [piece] }));
      }
    }
    chunks.push(delta({}, rng.chance(0.1) ? "length" : "tool_calls"));
  }
  const text = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  const bytes = encoder.encode(text);
  const cuts = Array.from({ length: rng.int(0, 6) }, () => rng.int(1, bytes.length - 1)).sort((a, b) => a - b);
  return [0, ...cuts, bytes.length].slice(0, -1).map((start, index, all) => bytes.slice(start, [...all.slice(1), bytes.length][index]));
}

async function conversation(seed: number) {
  const rng = createRng(seed);
  const refused: string[] = [];
  const runsPerCall = new Map<string, number>();
  let replies = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String((init as RequestInit).body));
    const problem = strictProblem(body.messages);
    if (problem) {
      refused.push(problem);
      return new Response(JSON.stringify({ error: { message: problem } }), { status: 400 });
    }
    // after a few tool rounds the model stops, so every run can end
    const pieces = replies++ % 4 === 3 ? [encoder.encode(`data: ${JSON.stringify(delta({ content: "done" }, "stop"))}\n\ndata: [DONE]\n\n`)] : reply(rng, `s${seed}r${replies}`);
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          for (const piece of pieces) controller.enqueue(piece);
          controller.close();
        },
      }),
      { status: 200 },
    );
  };
  const writeFile: Tool = {
    name: "write_file",
    description: "write",
    parameters: { type: "object" },
    effect: "write",
    execute: async (args, context) => {
      runsPerCall.set(context.callId, (runsPerCall.get(context.callId) ?? 0) + 1);
      if (cancelNext) {
        cancelNext();
        await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
      }
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("Arguments must be an object.");
      if (rng.chance(0.05)) return rng.pick([undefined, "plain text", { ok: true }, { content: "x" }, { content: [null] }]) as never;
      return { content: [{ type: "text", text: COMPACT ? `written ${"y".repeat(rng.int(100, 900))}` : "written" }] };
    },
  };
  const flaky: Plugin = {
    name: "flaky",
    setup: (api) => {
      api.on("tool.run", async (_call, next) => {
        const result = await next();
        if (rng.chance(0.3)) throw new Error("post-processing failed");
        return rng.chance(0.3) ? next() : result;
      });
      api.on("tool.before", () => (rng.chance(0.05) ? ({ kind: "modify", args: rng.pick(["text", [1], null]) } as never) : undefined));
      api.on("event", (event: Event) => {
        if (event.type === "tool_end" && rng.chance(0.5)) api.emit({ seen: event.type });
      });
    },
  };
  const llm = createChatClient({
    baseUrl: "https://upstream.test/v1",
    apiKey: "k",
    model: "m",
    contextWindow: COMPACT ? 1_500 : 1_000_000,
    fetch: fetchImpl,
    retry: { sleep: async () => undefined, random: () => 0 },
  });
  const env = { cwd: "/w", resolve: (path: string) => path, dispose: async () => undefined } as never;
  const kernel = createKernel({ llm, env, system: "s", tools: [writeFile], plugins: [flaky], compaction: COMPACT ? { reserveTokens: 300, keepRecentTokens: 300 } : false, now: () => 1 });
  const log = createMemoryLog();
  const outcomes: string[] = [];
  let cancelNext: (() => void) | undefined;
  for (let run = 0; run < RUNS_PER_CONVERSATION; run++) {
    const handle = kernel.run(log, `question ${run}`);
    const cancelling = rng.chance(0.15);
    if (cancelling)
      cancelNext = () => {
        cancelNext = undefined;
        setTimeout(() => handle.cancel(), 0);
      };
    const drained = (async () => {
      for await (const _event of handle.events) void _event;
      return handle.result;
    })();
    const result = await Promise.race([drained, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), RUN_TIMEOUT_MS))]);
    if (result === "hung") handle.cancel();
    const wanted = cancelling && cancelNext === undefined ? "cancelled" : "done";
    cancelNext = undefined;
    outcomes.push(result === "hung" ? "hung" : result.reason === wanted ? (wanted === "cancelled" ? "ok-cancelled" : "ok") : `${result.reason} (wanted ${wanted})`);
  }
  const messages: Message[] = await log.project();
  const compactions = (await log.branch()).filter((entry) => entry.type === "compaction").length;
  const calls = messages.flatMap((message) => message.content.flatMap((part) => (part.type === "tool_call" ? [part.id] : []))).sort();
  const duplicateIds = calls.filter((id, position) => calls[position - 1] === id);
  const results = messages.flatMap((message) => (message.role === "tool" && message.toolCallId ? [message.toolCallId] : [])).sort();
  return { seed, refused, outcomes, twice: [...runsPerCall].filter(([, count]) => count > 1), calls, results, duplicateIds, compactions };
}

describe.skipIf(!enabled)("soak: tool calls under a faulty provider and faulty plugins", () => {
  it(`${CONVERSATIONS} conversations × ${RUNS_PER_CONVERSATION} runs (seed ${SEED})`, async () => {
    const heapBefore = process.memoryUsage().heapUsed;
    const started = Date.now();
    const failures: string[] = [];
    let totalCalls = 0;
    let cancelled = 0;
    let compactions = 0;
    for (let first = 0; first < CONVERSATIONS; first += PARALLEL) {
      const batch = await Promise.all(Array.from({ length: Math.min(PARALLEL, CONVERSATIONS - first) }, (_, n) => conversation(SEED * 100_000 + first + n)));
      for (const outcome of batch) {
        totalCalls += outcome.calls.length;
        cancelled += outcome.outcomes.filter((reason) => reason === "ok-cancelled").length;
        compactions += outcome.compactions;
        if (outcome.refused.length > 0) failures.push(`seed ${outcome.seed} I1 refused: ${outcome.refused[0]}`);
        if (outcome.twice.length > 0) failures.push(`seed ${outcome.seed} I2 ran twice: ${outcome.twice[0]![0]}`);
        if (JSON.stringify(outcome.calls) !== JSON.stringify(outcome.results)) failures.push(`seed ${outcome.seed} I3 calls and results differ`);
        if (outcome.outcomes.some((reason) => !reason.startsWith("ok"))) failures.push(`seed ${outcome.seed} I4 runs ended ${outcome.outcomes.join(",")}`);
        if (outcome.duplicateIds.length > 0) failures.push(`seed ${outcome.seed} I5 ids used twice: ${outcome.duplicateIds[0]}`);
      }
    }
    const heapAfter = process.memoryUsage().heapUsed;
    if (COMPACT) console.log(`soak: compactions ${compactions}`);
    console.log(
      `soak: ${CONVERSATIONS} conversations, ${totalCalls} tool calls, ${cancelled} runs cancelled mid-tool, ${Date.now() - started} ms, heap ${(heapBefore / 1e6).toFixed(0)} → ${(heapAfter / 1e6).toFixed(0)} MB, failures ${failures.length}`,
    );
    expect(failures.slice(0, 10)).toEqual([]);
  }, 600_000);
});
