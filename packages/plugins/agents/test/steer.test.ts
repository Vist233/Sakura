// A message to a sub-agent that is working reaches it before its next request, whenever it comes: also in the moment it finishes.
import { createKernel } from "@sakura/kernel";
import type { Environment, Log, Tool } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { createFauxClient } from "@sakura/testing";
import { expect, it } from "vitest";
import { agentsPlugin } from "../src/index.ts";

const env = { cwd: "/", resolve: (p: string) => p } as unknown as Environment;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(script: Parameters<typeof createFauxClient>[0], wrap: (log: Log) => Log = (log) => log) {
  const faux = createFauxClient(script);
  // a reply takes a moment, as a real one does
  const llm = {
    ...faux,
    async *stream(request: Parameters<typeof faux.stream>[0], signal: AbortSignal) {
      await settle();
      yield* faux.stream(request, signal);
    },
  };
  const tools = new Map<string, Tool>();
  const plugin = agentsPlugin({
    createChild: () => createKernel({ llm, env, system: "child", compaction: false }),
    openLog: async () => wrap(createMemoryLog()),
  });
  plugin.setup({ on: () => undefined, emit: () => undefined, registerTool: (tool) => void tools.set(tool.name, tool) });
  const log = createMemoryLog();
  const run = async (name: string, args: unknown) => {
    const result = await tools.get(name)!.execute(args, { log, env, signal: new AbortController().signal, callId: "c", notify: () => undefined, watch: () => () => undefined });
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
  return { llm, run };
}
const texts = (request: { messages: Array<{ role: string; content: Array<{ type: string }> }> }) =>
  request.messages.filter((message) => message.role === "user").map((message) => message.content.map((part) => (part as { text?: string }).text ?? "").join(""));

it("is seen before the next step, not after all of the work", async () => {
  const { llm, run } = setup((_request, index) => (index < 5 ? { toolCalls: [{ name: "nope", args: {} }] } : { text: "done" }));
  await run("delegate", { message: "task", background: true });
  while (llm.requests.length < 1) await settle();
  await run("delegate", { to: "general-1", message: "CHANGE COURSE" });
  await run("agent_view", { id: "general-1", wait_seconds: 5 });
  const first = llm.requests.findIndex((request) => texts(request).includes("CHANGE COURSE"));
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThan(5);
});

// The message is sent at every step of the ending: before each read or write of the log after the last reply.
for (const at of Array.from({ length: 12 }, (_, i) => i)) {
  it(`is not lost while the sub-agent finishes (log operation ${at} after its last reply)`, async () => {
    let answered = false;
    let left = at;
    let sent: Promise<string> | undefined;
    let over = false;
    const maybe = () => {
      if (answered && !over && !sent && left-- === 0) sent = run("delegate", { to: "general-1", message: "LATE" });
    };
    const { llm, run } = setup(
      () => {
        answered = true;
        return { text: "done" };
      },
      (log) => ({
        append: async (body) => (maybe(), log.append(body)),
        branch: async () => (maybe(), log.branch()),
        project: async (upTo) => (maybe(), log.project(upTo)),
      }),
    );
    await run("delegate", { message: "task", background: true });
    await run("agent_view", { id: "general-1", wait_seconds: 5 });
    over = true; // it ended before that many operations: the message then starts it again
    sent ??= run("delegate", { to: "general-1", message: "LATE", background: true });
    await sent;
    await run("agent_view", { id: "general-1", wait_seconds: 5 });
    expect(texts(llm.requests.at(-1)!).filter((text) => text === "LATE")).toHaveLength(1);
  });
}

it("agent_stop stops it, also with a message it has not seen", async () => {
  const { llm, run } = setup(() => ({ hang: true }));
  await run("delegate", { message: "task", background: true });
  while (llm.requests.length < 1) await settle();
  await run("delegate", { to: "general-1", message: "MORE" });
  await run("agent_stop", { id: "general-1" });
  await settle();
  expect(llm.requests).toHaveLength(1);
  expect(await run("agent_view", { id: "general-1" })).toMatch(/stopped[\s\S]*not seen/);
});

it("agent_stop in the moment its run has just ended still stops it: the message it had not seen does not start it again", async () => {
  let runs = 0;
  let release!: () => void;
  const eventsSeen = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tools = new Map<string, Tool>();
  const plugin = agentsPlugin({
    // a run that is over, whose events are still being read
    createChild: () => ({
      run: () => {
        runs++;
        const events = { [Symbol.asyncIterator]: () => ({ next: () => eventsSeen.then(() => ({ done: true as const, value: undefined })) }) };
        return { events, result: settle().then(() => ({ reason: "done" as const })), queue: () => undefined, steer: () => undefined, cancel: () => undefined };
      },
    }),
  });
  plugin.setup({ on: () => undefined, emit: () => undefined, registerTool: (tool) => void tools.set(tool.name, tool) });
  const context = { log: createMemoryLog(), env, signal: new AbortController().signal, callId: "c", notify: () => undefined, watch: () => () => undefined };
  await tools.get("delegate")!.execute({ message: "task", background: true }, context);
  await tools.get("delegate")!.execute({ to: "general-1", message: "MORE" }, context);
  await settle();
  await settle();
  const stopping = tools.get("agent_stop")!.execute({ id: "general-1" }, context);
  release();
  await stopping;
  expect(runs).toBe(1);
});
