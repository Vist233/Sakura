import type { Plugin } from "../src/index.ts";
import { describe, expect, it } from "vitest";
import { delay, finish, roles, setup, text, textOf, tool } from "./helpers.ts";

// A cancelled request must not stay in the conversation as if it were still waiting for an answer: the next message would be answered together with it.
// So a cancel ends with a short assistant note, and the history is complete.
const slow = () => tool("slow", () => new Promise((resolve) => setTimeout(() => resolve({ content: text("late") }), 200)), { effect: "write" });

describe("a cancelled run leaves a note that it was interrupted", () => {
  it("when the model was still answering", async () => {
    const { kernel, log } = setup({ script: [{ hang: true }] });
    const handle = kernel.run(log, "write a long essay");
    await delay(5);
    handle.cancel();
    expect((await finish(handle)).result.reason).toBe("cancelled");
    expect(await roles(log)).toEqual(["user", "assistant"]);
    expect(textOf((await log.project()).at(-1)!)).toMatch(/interrupted/i);
  });

  it("when tools were running, after the results that say they were cancelled", async () => {
    const { kernel, log } = setup({ script: [{ toolCalls: [{ name: "slow", args: {}, id: "c1" }] }, { text: "never" }], tools: [slow()] });
    const handle = kernel.run(log, "go");
    await delay(30);
    handle.cancel();
    await finish(handle);
    expect(await roles(log)).toEqual(["user", "assistant", "tool", "assistant"]);
  });

  it("so the next message is not answered together with the cancelled one", async () => {
    const built = setup({ script: [{ hang: true }, { text: "second answer" }] });
    const handle = built.kernel.run(built.log, "write a long essay");
    await delay(5);
    handle.cancel();
    await finish(handle);
    await finish(built.kernel.run(built.log, "which file did I ask for?"));
    const sent = built.llm.requests.at(-1)!.messages;
    expect(sent.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(textOf(sent[1]!)).toMatch(/interrupted/i);
  });

  it("and running again with nothing new does not send the cancelled request to the model again", async () => {
    const built = setup({ script: [{ hang: true }, { text: "should not be asked" }] });
    const handle = built.kernel.run(built.log, "write a long essay");
    await delay(5);
    handle.cancel();
    await finish(handle);
    const before = built.llm.requests.length;
    expect((await finish(built.kernel.run(built.log))).result.reason).toBe("done");
    expect(built.llm.requests.length).toBe(before);
  });

  it("only once, and not when the conversation already ends with an answer", async () => {
    const built = setup({ script: [{ text: "all done" }] });
    const handle = built.kernel.run(built.log, "hi");
    await finish(handle);
    handle.cancel();
    expect(await roles(built.log)).toEqual(["user", "assistant"]);
    expect(textOf((await built.log.project()).at(-1)!)).toBe("all done");
  });
});

// A tool that has started and does not honour the signal can still finish its effect after the cancel (TLA+ `NoEffectAfterCancelled`).
// The result in the log must not say it never finished: the model could run it again believing nothing happened.
describe("the result of a cancelled call says whether the tool had started", () => {
  const resultText = async (log: Parameters<typeof roles>[0]) => {
    const toolMessage = (await log.project()).find((message) => message.role === "tool");
    return textOf(toolMessage!);
  };

  it("a tool that was running may have partially run", async () => {
    const { kernel, log } = setup({ script: [{ toolCalls: [{ name: "slow", args: {}, id: "c1" }] }, { text: "never" }], tools: [slow()] });
    const handle = kernel.run(log, "go");
    await delay(30);
    handle.cancel();
    await finish(handle);
    expect(await resultText(log)).toMatch(/may have partially run/);
  });

  it("a call whose wrapper never reached the tool was cancelled before it started", async () => {
    const stuck: Plugin = { name: "queue", setup: (api) => api.on("tool.run", () => new Promise(() => undefined)) };
    const { kernel, log } = setup({ script: [{ toolCalls: [{ name: "slow", args: {}, id: "c1" }] }, { text: "never" }], tools: [slow()], plugins: [stuck] });
    const handle = kernel.run(log, "go");
    await delay(30);
    handle.cancel();
    await finish(handle);
    expect(await resultText(log)).toMatch(/cancelled before this tool finished/);
  });
});

describe("what ends a run as cancelled", () => {
  /** A model that waits until the request is aborted, then fails in the way given. */
  const failingAfterAbort = (fail: () => Error) => ({
    model: { id: "waiting", contextWindow: 100_000, supportsImages: false },
    // biome-ignore lint/correctness/useYield: it never produces an event; it fails when the request is aborted
    async *stream(_request: unknown, signal: AbortSignal) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw fail();
    },
  });
  const runWith = async (llm: unknown, cancelAfterMs?: number) => {
    const { createKernel } = await import("../src/index.ts");
    const { createMemoryLog } = await import("@sakura/session");
    const log = createMemoryLog({ now: () => 1000 });
    const kernel = createKernel({ llm: llm as never, env: (await import("./helpers.ts")).env, system: "s", compaction: false, now: () => 1000 });
    const handle = kernel.run(log, "go");
    if (cancelAfterMs !== undefined) setTimeout(() => handle.cancel(), cancelAfterMs);
    return (await finish(handle)).result;
  };

  it("a request that is cancelled is cancelled, whatever way the connection then fails (not an error of the provider)", async () => {
    expect(
      await runWith(
        failingAfterAbort(() => new Error("connection reset by peer")),
        20,
      ),
    ).toEqual({ reason: "cancelled" });
  });

  it("an abort of the request that nobody asked for (a timeout of the client) is also a cancelled run, not an error", async () => {
    const aborting = {
      model: { id: "aborting", contextWindow: 100_000, supportsImages: false },
      // biome-ignore lint/correctness/useYield: it never produces an event
      async *stream() {
        throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      },
    };
    expect(await runWith(aborting)).toEqual({ reason: "cancelled" });
  });
});

describe("a compaction that is cut short by a cancel", () => {
  it("is not taken for a failed compaction that the run carries on from: the run ends as cancelled and says nothing of a compaction that failed", async () => {
    const { createKernel } = await import("../src/index.ts");
    const { createMemoryLog } = await import("@sakura/session");
    const log = createMemoryLog({ now: () => 1000 });
    for (let turn = 0; turn < 6; turn++) {
      await log.append({ type: "message", message: { role: "user", content: [{ type: "text", text: `question ${turn} ${"x".repeat(2000)}` }], ts: 1 } });
      await log.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `answer ${turn} ${"y".repeat(2000)}` }], ts: 1 } });
    }
    const llm = {
      model: { id: "waiting", contextWindow: 20_000, supportsImages: false },
      // biome-ignore lint/correctness/useYield: it never produces an event; it fails when the request is aborted
      async *stream(_request: unknown, signal: AbortSignal) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("connection reset by peer"); // not an abort: only the cancel says what this is
      },
    };
    const kernel = createKernel({ llm: llm as never, env: (await import("./helpers.ts")).env, system: "s", compaction: { reserveTokens: 19_000, keepRecentTokens: 100 }, now: () => 1000 });
    const handle = kernel.run(log, "one more");
    setTimeout(() => handle.cancel(), 50);
    const { events, result } = await finish(handle);
    expect(result).toEqual({ reason: "cancelled" });
    expect(events.some((event) => event.type === "compaction_end")).toBe(true); // a compaction was really started
    expect(events.filter((event) => event.type === "plugin" && event.name === "compaction")).toEqual([]);
  });
});
