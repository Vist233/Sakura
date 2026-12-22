// Concurrent sub-agent operations in one session: parallel delegate calls racing across async openLog,
// parent abort during openLog, and every interleaving of child completion, agent_stop, and agent_view(wait_seconds).
import { describe, expect, it } from "vitest";
import type { Log, RunHandle, RunResult, Tool, ToolContext, UserInput } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { agentsPlugin } from "../src/index.ts";
import type { ChildKernel } from "../src/index.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ControlledRun {
  input?: UserInput | undefined;
  queued: UserInput[];
  cancelled: boolean;
  finish(result: RunResult): void;
}

function controlledKernel() {
  const runs: ControlledRun[] = [];
  const kernel: ChildKernel = {
    run(_log: Log, input?: UserInput): RunHandle {
      const done = deferred<RunResult>();
      const entry: ControlledRun = {
        input,
        queued: [],
        cancelled: false,
        finish(result) {
          done.resolve(result);
        },
      };
      runs.push(entry);
      return {
        events: (async function* () {})(),
        result: done.promise,
        queue(msg: UserInput) {
          entry.queued.push(msg);
        },
        steer() {},
        cancel() {
          entry.cancelled = true;
          done.resolve({ reason: "cancelled" });
        },
      };
    },
  };
  return { kernel, runs };
}

function collectTools(plugin: ReturnType<typeof agentsPlugin>): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  plugin.setup({
    registerTool(tool: Tool) {
      tools.set(tool.name, tool);
    },
  } as Parameters<typeof plugin.setup>[0]);
  return tools;
}

function makeCtx(log: Log, signal: AbortSignal): ToolContext {
  return {
    log,
    signal,
    watch: () => () => undefined,
  } as unknown as ToolContext;
}

describe("agents plugin concurrency & interleavings", () => {
  it("enforces maxRunning and maxRegistered across concurrent delegate calls awaiting openLog", async () => {
    const logGates: Array<Deferred<Log>> = [];
    const { kernel, runs } = controlledKernel();
    const plugin = agentsPlugin({
      createChild: () => kernel,
      maxRegistered: 2,
      maxRunning: 1,
      openLog: () => {
        const d = deferred<Log>();
        logGates.push(d);
        return d.promise;
      },
    });
    const tools = collectTools(plugin);
    const delegate = tools.get("delegate")!;
    const parentLog = createMemoryLog();
    const ac = new AbortController();

    // Launch 3 concurrent background delegates while maxRunning=1 and maxRegistered=2.
    const calls = [
      delegate.execute({ message: "task-1", background: true }, makeCtx(parentLog, ac.signal)),
      delegate.execute({ message: "task-2", background: true }, makeCtx(parentLog, ac.signal)),
      delegate.execute({ message: "task-3", background: true }, makeCtx(parentLog, ac.signal)),
    ];

    // Release all pending openLog gates simultaneously.
    for (const gate of logGates) gate.resolve(createMemoryLog());
    const results = await Promise.all(calls);

    const started = results.filter((r) => !r.isError);
    const rejected = results.filter((r) => r.isError);
    expect(started).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    expect(runs).toHaveLength(1);

    // Finish the first child so a slot frees up, then race 2 more delegates (only 1 fits in maxRegistered=2).
    runs[0]!.finish({ reason: "done" });
    await Promise.resolve();
    await Promise.resolve();

    const beforeGates = logGates.length;
    const moreCalls = [
      delegate.execute({ message: "task-4", background: true }, makeCtx(parentLog, ac.signal)),
      delegate.execute({ message: "task-5", background: true }, makeCtx(parentLog, ac.signal)),
    ];
    for (let i = beforeGates; i < logGates.length; i++) logGates[i]!.resolve(createMemoryLog());
    const moreResults = await Promise.all(moreCalls);

    expect(moreResults.filter((r) => !r.isError)).toHaveLength(1);
    expect(moreResults.filter((r) => r.isError)).toHaveLength(1);
    expect(runs).toHaveLength(2);
    runs[1]!.finish({ reason: "done" });
  });

  it.each([false, true])("starts no child when the parent aborts during openLog (background: %s)", async (background) => {
    const logGate = deferred<Log>();
    const { kernel, runs } = controlledKernel();
    const plugin = agentsPlugin({
      createChild: () => kernel,
      openLog: () => logGate.promise,
    });
    const tools = collectTools(plugin);
    const delegate = tools.get("delegate")!;
    const parentLog = createMemoryLog();
    const ac = new AbortController();

    const call = delegate.execute({ message: "work", background }, makeCtx(parentLog, ac.signal));
    // Parent aborts while openLog is still pending.
    ac.abort();
    logGate.resolve(createMemoryLog());

    const result = await Promise.race([call, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("delegate hung after parent abort during openLog")), 300))]);
    // Child must never be started after the parent already aborted during openLog.
    expect(runs).toHaveLength(0);
    expect(result.isError).toBe(true);
  });

  it("handles every interleaving of child finish, agent_stop, and agent_view(wait_seconds)", async () => {
    for (const order of ["finish-then-stop", "stop-then-finish", "view-then-finish", "view-then-abort"] as const) {
      const { kernel, runs } = controlledKernel();
      const plugin = agentsPlugin({ createChild: () => kernel });
      const tools = collectTools(plugin);
      const delegate = tools.get("delegate")!;
      const agentView = tools.get("agent_view")!;
      const agentStop = tools.get("agent_stop")!;
      const parentLog = createMemoryLog();
      const ac = new AbortController();

      await delegate.execute({ message: "bg", background: true }, makeCtx(parentLog, ac.signal));
      const list = await agentView.execute({}, makeCtx(parentLog, ac.signal));
      const id = (list.content[0] as { text: string }).text.split(" ")[0]!;

      if (order === "finish-then-stop") {
        runs[0]!.finish({ reason: "done" });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const res = await agentStop.execute({ id }, makeCtx(parentLog, ac.signal));
        expect((res.content[0] as { text: string }).text).toContain("not running (idle)");
      } else if (order === "stop-then-finish") {
        const stopPromise = agentStop.execute({ id }, makeCtx(parentLog, ac.signal));
        const res = await stopPromise;
        expect(runs[0]!.cancelled).toBe(true);
        expect((res.content[0] as { text: string }).text).toContain("Stopped");
      } else if (order === "view-then-finish") {
        const viewPromise = agentView.execute({ id, wait_seconds: 60 }, makeCtx(parentLog, ac.signal));
        runs[0]!.finish({ reason: "done" });
        const res = await viewPromise;
        expect((res.content[0] as { text: string }).text).toContain("idle");
      } else {
        const viewAc = new AbortController();
        const viewPromise = agentView.execute({ id, wait_seconds: 60 }, makeCtx(parentLog, viewAc.signal));
        viewAc.abort();
        const res = await viewPromise;
        expect((res.content[0] as { text: string }).text).toContain("running");
        runs[0]!.finish({ reason: "done" });
      }
    }
  });
});
