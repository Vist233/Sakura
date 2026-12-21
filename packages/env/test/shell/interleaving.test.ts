// Every order in which the things that can happen to a command can happen: it ends, its time limit passes, the caller aborts, the session is disposed; with a second
// command waiting behind it. The real module runs on a fake machine and a fake clock, so each order is exact. At every order: the result is delivered once, a
// command that moved was never also stopped, the second command starts only after the first has its result and from the right state, and after dispose nothing
// the session waits for is left running. Kind of test: simple (no real process).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Machine, MachineStart, Started } from "../../src/shell/contract.ts";
import { createShell } from "../../src/shell/run.ts";

interface Fake {
  machine: Machine;
  starts: Array<{ pid: number; script: string; at: number }>;
  signals: Array<{ pid: number; signal: string }>;
  log: string[];
  end(pid: number, code?: number): void;
  alive(): number[];
  statePath(pid: number): string | undefined;
  files(): string[];
  /** The next reads of output wait until `open()` (a read that is slow, as one over a connection is). */
  hold(): void;
  open(): void;
  /** The next writeText to a moved marker waits until `openWrite()` (for testing dispose during the move). */
  holdWrite(): void;
  openWrite(): void;
  /** Simulates the OS giving a finished pid to an unrelated process (different startTime). */
  reusePid(pid: number): void;
}

function fakeMachine(): Fake {
  const files = new Map<string, string>();
  const ends = new Map<number, (info: { code: number | null }) => void>();
  const ended = new Set<number>();
  const reused = new Set<number>();
  const dirs = new Map<number, string>();
  const stateOf = new Map<number, string>();
  let nextPid = 100;
  let gate: Promise<void> = Promise.resolve();
  let openGate: () => void = () => undefined;
  let writeGate: Promise<void> = Promise.resolve();
  let openWriteGate: () => void = () => undefined;
  const fake: Fake = {
    starts: [],
    signals: [],
    log: [],
    end(pid, code = 0) {
      if (ended.has(pid)) return;
      ended.add(pid);
      const state = stateOf.get(pid);
      if (state) files.set(state, "state");
      files.set(`${dirs.get(pid)}/end`, String(code));
      ends.get(pid)?.({ code });
    },
    alive: () => [...ends.keys()].filter((pid) => !ended.has(pid)),
    statePath: (pid) => stateOf.get(pid),
    files: () => [...files.keys()],
    hold() {
      gate = new Promise<void>((resolve) => (openGate = resolve));
    },
    open() {
      openGate();
    },
    holdWrite() {
      writeGate = new Promise<void>((resolve) => (openWriteGate = resolve));
    },
    openWrite() {
      openWriteGate();
    },
    reusePid(pid) {
      reused.add(pid);
    },
    machine: undefined as unknown as Machine,
  };
  fake.machine = {
    async start({ jobDir, script }: MachineStart): Promise<Started> {
      const pid = nextPid++;
      dirs.set(pid, jobDir);
      const state = /'([^']*state-[^']*\.sh)\.tmp'/.exec(script)?.[1];
      if (state) stateOf.set(pid, state);
      fake.starts.push({ pid, script, at: fake.log.length });
      fake.log.push(`start ${pid}`);
      const exited = new Promise<{ code: number | null }>((resolve) => ends.set(pid, resolve));
      return { pid, startTime: "t", exited, release() {} };
    },
    async signalGroup(pid, signal) {
      fake.signals.push({ pid, signal });
      if (signal === "TERM") fake.end(pid, 143);
      if (signal === "KILL") fake.end(pid, 137);
    },
    isAlive: async (pid) => !ended.has(pid) || reused.has(pid),
    groupAlive: async (pid) => !ended.has(pid) || reused.has(pid),
    startTime: async (pid) => (reused.has(pid) ? "other" : "t"),
    readFrom: async () => {
      await gate;
      return { bytes: new Uint8Array(0), size: 0, skipped: false };
    },
    readText: async (path) => files.get(path),
    writeText: async (path, text) => {
      if (path.endsWith("/moved")) await writeGate;
      files.set(path, text);
    },
    exists: async (path) => files.has(path),
    remove: async (path) => {
      for (const key of [...files.keys()]) if (key === path || key.startsWith(`${path}/`)) files.delete(key);
    },
    listDirectories: async () => [],
    listFiles: async () => [],
    ageSeconds: async () => 0,
  };
  return fake;
}

const EVENTS = ["end", "limit", "abort", "dispose"] as const;
type Event = (typeof EVENTS)[number];

/** Every ordered selection of the events: each order, and each way to leave some out. */
function orders(): Event[][] {
  const result: Event[][] = [[]];
  const grow = (prefix: Event[]) => {
    for (const event of EVENTS) {
      if (prefix.includes(event)) continue;
      const next = [...prefix, event];
      result.push(next);
      grow(next);
    }
  };
  grow([]);
  return result;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the orders in which a command's end, its limit, an abort and a dispose can come", () => {
  for (const order of orders()) {
    it(`order: ${order.join(", ") || "none"}`, async () => {
      const fake = fakeMachine();
      const shell = createShell({ cwd: "/work", machine: fake.machine, jobsDir: "/jobs", killGraceMs: 50 });
      const controller = new AbortController();
      const results: string[] = [];
      const first = shell.exec("one", { timeoutMs: 1000, onTimeout: "background", signal: controller.signal }).then((result) => {
        results.push("first");
        fake.log.push("result 1");
        return result;
      });
      const second = shell.exec("two", {}).then((result) => {
        results.push("second");
        fake.log.push("result 2");
        return result;
      });
      const third = shell.exec("three", {});
      await vi.advanceTimersByTimeAsync(10);
      const pid1 = fake.starts[0]!.pid;
      for (const event of order) {
        if (event === "end") fake.end(pid1);
        if (event === "limit") await vi.advanceTimersByTimeAsync(1200);
        if (event === "abort") controller.abort();
        if (event === "dispose") void shell.dispose();
        await vi.advanceTimersByTimeAsync(20);
      }
      const aliveAfterEvents = fake.alive();
      const signalledAfterEvents = fake.signals.map((signal) => signal.pid);
      // let everything finish: whatever still runs ends by itself, as a real command does
      for (let round = 0; round < 6; round++) {
        await vi.advanceTimersByTimeAsync(300);
        for (const pid of fake.alive()) if (!(order.includes("dispose") && fake.signals.some((s) => s.pid === pid))) fake.end(pid);
      }
      await vi.advanceTimersByTimeAsync(5000);
      const one = await first;
      const two = await second;
      await third;

      expect(results).toEqual(["first", "second"]); // each result once, in order
      const signalled = (pid: number) => fake.signals.some((s) => s.pid === pid);
      // a limit that comes first moves the command, and nothing that comes after touches it
      if (order[0] === "limit") expect(one.background).toBeDefined();
      if (one.background) {
        expect(one.timedOut).toBe(false);
        expect(one.exitCode).toBeNull();
        expect(order.includes("limit")).toBe(true);
        expect(signalled(pid1)).toBe(false);
      }
      if (one.timedOut) expect(signalled(pid1)).toBe(true);
      // the commands behind it start after it has its result, and never from the state of a command that moved
      const later = fake.starts.slice(1);
      for (const start of later) expect(fake.log.slice(0, start.at).includes("result 1")).toBe(true);
      const movedState = fake.statePath(pid1);
      if (one.background && movedState) for (const start of later) expect(start.script.includes(movedState), "a later command started from the state of the one that moved").toBe(false);
      if (later.length === 0) {
        expect(order.includes("dispose")).toBe(true);
        expect(two.output).toBe("the shell is closed");
      }
      // no state file is left behind: at most the one the next command would start from, and none after a dispose
      const states = fake.files().filter((name) => /\/state-[^/]*\.sh$/.test(name));
      expect(states.length, `state files left: ${states.join(", ")}`).toBeLessThanOrEqual(order.includes("dispose") ? 0 : 1);
      // after a dispose nothing that the session waits for is left running: each such process was signalled (the one that moved is left alone, on purpose)
      if (order.includes("dispose")) {
        const afterDispose = order.indexOf("dispose");
        for (const pid of aliveAfterEvents) {
          if (one.background && pid === pid1) continue;
          if (order.slice(0, afterDispose).includes("limit") && pid === pid1) continue;
          expect(signalledAfterEvents.includes(pid), `process ${pid} was left running by dispose`).toBe(true);
        }
      }
    });
  }
});

describe("the window between the limit and the move, and the end of a moved command next to the next one", () => {
  for (const interruption of ["abort", "dispose"] as const) {
    it(`a ${interruption} that comes while the output is read after the limit stops the command: it is not moved`, async () => {
      const fake = fakeMachine();
      const shell = createShell({ cwd: "/work", machine: fake.machine, jobsDir: "/jobs", killGraceMs: 50 });
      const controller = new AbortController();
      const running = shell.exec("one", { timeoutMs: 1000, onTimeout: "background", signal: controller.signal });
      await vi.advanceTimersByTimeAsync(10);
      fake.hold(); // from here a read of the output does not come back
      await vi.advanceTimersByTimeAsync(1100); // the limit passes, and the read after it is waiting
      if (interruption === "abort") controller.abort();
      else void shell.dispose();
      await vi.advanceTimersByTimeAsync(20);
      fake.open();
      await vi.advanceTimersByTimeAsync(500);
      const result = await running;
      expect(result.background).toBeUndefined();
      expect(fake.signals.some((signal) => signal.signal === "TERM")).toBe(true);
    });
  }

  it("a moved command that ends after the next command still leaves the next command's state as the shell's, whatever order they end in", async () => {
    for (const order of ["first then second", "second then first"] as const) {
      const fake = fakeMachine();
      const shell = createShell({ cwd: "/work", machine: fake.machine, jobsDir: "/jobs", killGraceMs: 50 });
      const moved = shell.exec("one", { timeoutMs: 500, onTimeout: "background" });
      await vi.advanceTimersByTimeAsync(10);
      const pid1 = fake.starts[0]!.pid;
      await vi.advanceTimersByTimeAsync(700);
      expect((await moved).background).toBeDefined();
      const second = shell.exec("two", {});
      await vi.advanceTimersByTimeAsync(50);
      const pid2 = fake.starts[1]!.pid;
      if (order === "first then second") {
        fake.end(pid1);
        await vi.advanceTimersByTimeAsync(300);
        fake.end(pid2);
      } else {
        fake.end(pid2);
        await vi.advanceTimersByTimeAsync(300);
        fake.end(pid1);
      }
      await vi.advanceTimersByTimeAsync(500);
      await second;
      const third = shell.exec("three", {});
      await vi.advanceTimersByTimeAsync(50);
      const script = fake.starts[2]!.script;
      expect(script, order).toContain(fake.statePath(pid2)!);
      expect(script, order).not.toContain(fake.statePath(pid1)!);
      fake.end(fake.starts[2]!.pid);
      await vi.advanceTimersByTimeAsync(300);
      await third;
      await shell.dispose();
      await vi.advanceTimersByTimeAsync(300);
      expect(
        fake.files().filter((name) => /\/state-[^/]*\.sh$/.test(name)),
        order,
      ).toEqual([]);
    }
  });

  it("dispose while writing the moved marker does not kill a command already committed to the background", async () => {
    const fake = fakeMachine();
    const shell = createShell({ cwd: "/work", machine: fake.machine, jobsDir: "/jobs", killGraceMs: 50 });
    const running = shell.exec("one", { timeoutMs: 500, onTimeout: "background" });
    await vi.advanceTimersByTimeAsync(10);
    fake.holdWrite();
    await vi.advanceTimersByTimeAsync(600); // limit passes, running.moved = true, now awaiting writeText("moved")
    const disposing = shell.dispose();
    await vi.advanceTimersByTimeAsync(20);
    fake.openWrite();
    await vi.advanceTimersByTimeAsync(100);
    const result = await running;
    await disposing;
    expect(result.background).toBeDefined();
    expect(fake.signals).toEqual([]);
  });

  it("kill() never signals a reused pid on TERM or after the KILL grace timer", async () => {
    // Case 1: pid reused after TERM, before KILL grace timer fires.
    const fake = fakeMachine();
    const shell = createShell({ cwd: "/work", machine: fake.machine, jobsDir: "/jobs", killGraceMs: 50 });
    const controller = new AbortController();
    const running = shell.exec("one", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(10);
    const pid = fake.starts[0]!.pid;
    controller.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.signals).toEqual([{ pid, signal: "TERM" }]);
    fake.reusePid(pid);
    await vi.advanceTimersByTimeAsync(100);
    await running;
    expect(fake.signals).toEqual([{ pid, signal: "TERM" }]);
    await shell.dispose();

    // Case 2: process exited and pid reused before TERM is ever sent.
    const fake2 = fakeMachine();
    const shell2 = createShell({ cwd: "/work", machine: fake2.machine, jobsDir: "/jobs", killGraceMs: 50 });
    const handle = shell2.spawn("bg", {});
    await vi.advanceTimersByTimeAsync(10);
    const pid2 = fake2.starts[0]!.pid;
    fake2.end(pid2, 0);
    fake2.reusePid(pid2);
    handle.kill();
    await vi.advanceTimersByTimeAsync(100);
    expect(fake2.signals).toEqual([]);
    await shell2.dispose();
  });
});
