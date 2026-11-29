// Probes for "a plugin and next() call each other until the agent hangs" (problem B).
// Each test states the property it checks; all of them failed on 0.5.7 before the fix.
import { describe, expect, it } from "vitest";
import type { Event, Plugin } from "../src/index.ts";
import { finish, setup, text, tool } from "./helpers.ts";

const plugin = (name: string, setupFn: Plugin["setup"]): Plugin => ({ name, setup: setupFn });
const oneCall = [{ toolCalls: [{ name: "write_file", args: { path: "a" }, id: "c1" }] }, { text: "done" }];

/** A tool with a side effect; counts how often it really ran. */
function counted() {
  const state = { runs: 0 };
  const t = tool(
    "write_file",
    () => {
      state.runs++;
      return { content: text("written") };
    },
    { effect: "write" },
  );
  return { state, t };
}

/** Resolves with the run result, or with "hung" when the run has not ended in time. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "hung"> {
  return Promise.race([promise, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), ms))]);
}

describe("B1 tool.run: a wrapper that fails after next() must not run the tool again (contract: a failing handler is reported and skipped)", () => {
  it("one wrapper throws after next(): the side effect happens once", async () => {
    const { state, t } = counted();
    const p = plugin("after-fails", (api) =>
      api.on("tool.run", async (_call, next) => {
        await next();
        throw new Error("post-processing failed");
      }),
    );
    const { kernel, log } = setup({ script: oneCall, tools: [t], plugins: [p] });
    await finish(kernel.run(log, "go"));
    expect(state.runs).toBe(1);
  });

  it("three nested wrappers each throw after next(): the side effect happens once (today it doubles per layer)", async () => {
    const { state, t } = counted();
    const layer = (name: string) =>
      plugin(name, (api) =>
        api.on("tool.run", async (_call, next) => {
          await next();
          throw new Error(`${name} failed`);
        }),
      );
    const { kernel, log } = setup({ script: oneCall, tools: [t], plugins: [layer("a"), layer("b"), layer("c")] });
    await finish(kernel.run(log, "go"));
    expect(state.runs).toBe(1);
  });
});

describe("B2 tool.run: next() runs what is inside it once (owner decision 2026-11-29: retries belong to plugins, not to next)", () => {
  it("a wrapper that calls next() twice gets the same result and the tool runs once", async () => {
    const { state, t } = counted();
    const p = plugin("twice", (api) =>
      api.on("tool.run", async (_call, next) => {
        await next();
        return next();
      }),
    );
    const { kernel, log } = setup({ script: oneCall, tools: [t], plugins: [p] });
    await finish(kernel.run(log, "go"));
    expect(state.runs).toBe(1);
  });
});

describe("B3 event: a plugin that emits while observing must not feed itself (contract: event hooks observe only)", () => {
  it("an observer that emits on every event: the run ends and only a bounded number of plugin events appear", async () => {
    let calls = 0;
    const loud = plugin("loud", (api) =>
      api.on("event", () => {
        calls++;
        api.emit({ seen: calls });
      }),
    );
    const { kernel, log } = setup({ script: [{ text: "hi" }], plugins: [loud] });
    const outcome = await within(finish(kernel.run(log, "go")), 5_000);
    expect(outcome).not.toBe("hung");
    const pluginEvents = (outcome as { events: Event[] }).events.filter((event) => event.type === "plugin").length;
    expect(pluginEvents, `handler ran ${calls} times`).toBeLessThan(50);
  });

  it("two observers answer each other's events: the run ends and the exchange stays bounded", async () => {
    let calls = 0;
    const answer = (name: string, other: string, opens: boolean) =>
      plugin(name, (api) => {
        api.on("event", (event) => {
          if (event.type === "plugin" && event.name === other) {
            calls++;
            api.emit({ reply: calls });
          }
        });
        if (opens) api.on("turn.end", () => void api.emit({ hello: true }));
      });
    const { kernel, log } = setup({ script: [{ text: "hi" }], plugins: [answer("ping", "pong", true), answer("pong", "ping", false)] });
    const outcome = await within(finish(kernel.run(log, "go")), 5_000);
    expect(outcome).not.toBe("hung");
    expect(calls).toBeLessThan(50);
  });
});

describe("B3b what one observer emits still reaches the other observers (found by review)", () => {
  it("a trace-like observer sees the metric another observer emits", async () => {
    const seen: string[] = [];
    const metric = plugin("metric", (api) => api.on("event", (event) => void (event.type === "run_start" && api.emit({ started: true }))));
    const trace = plugin("trace", (api) => api.on("event", (event) => void (event.type === "plugin" && seen.push(event.name))));
    const { kernel, log } = setup({ script: [{ text: "hi" }], plugins: [metric, trace] });
    await finish(kernel.run(log, "go"));
    expect(seen).toContain("metric");
  });
});

describe("B4 cancel while a tool.run wrapper waits (the wrapper gets no abort signal)", () => {
  it("cancel ends the run even when a wrapper waits on something that never comes", async () => {
    const { t } = counted();
    const stuck = plugin("queue", (api) => api.on("tool.run", () => new Promise(() => undefined)));
    const { kernel, log } = setup({ script: oneCall, tools: [t], plugins: [stuck] });
    const handle = kernel.run(log, "go");
    const drained = finish(handle);
    await new Promise((resolve) => setTimeout(resolve, 50));
    handle.cancel();
    expect(await within(drained, 2_000)).not.toBe("hung");
  });
});

describe("B4b a wrapper that answers after the cancel (found by review)", () => {
  it("the tool does not run once the run was cancelled, so the log's 'cancelled' is true", async () => {
    const { state, t } = counted();
    let release: (() => void) | undefined;
    const waiting = plugin("approval", (api) =>
      api.on("tool.run", async (_call, next) => {
        await new Promise<void>((resolve) => (release = resolve));
        return next();
      }),
    );
    const { kernel, log } = setup({ script: oneCall, tools: [t], plugins: [waiting] });
    const handle = kernel.run(log, "go");
    const drained = finish(handle);
    await new Promise((resolve) => setTimeout(resolve, 20));
    handle.cancel();
    await drained;
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.runs).toBe(0);
  });
});
