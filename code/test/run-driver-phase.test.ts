// Phase gate of the run driver, tested against a scripted fake agent so event order is fully controlled.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRunDriver } from "../src/run-driver.ts";
import { createTranscript } from "../src/transcript.ts";
import type { RunDriverOptions } from "../src/run-driver.ts";
import type { Agent, Event } from "../src/framework.ts";

/** A fake agent whose event stream is pushed by the test. */
function fakeAgent() {
  const buffered: Event[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let finish!: (value: unknown) => void;
  const result = new Promise((resolve) => {
    finish = resolve;
  });
  const calls = { steer: [] as string[], queue: [] as string[], cancel: 0 };
  const agent = {
    run: () => ({
      events: (async function* () {
        for (;;) {
          while (buffered.length > 0) yield buffered.shift()!;
          if (closed) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      })(),
      result,
    }),
    steer: (text: string) => void calls.steer.push(text),
    queue: (text: string) => void calls.queue.push(text),
    cancel: () => void calls.cancel++,
  } as unknown as Agent;
  const emit = (event: Event) => {
    buffered.push(event);
    wake?.();
  };
  const end = () => {
    closed = true;
    finish({ reason: "done" });
    wake?.();
  };
  return { agent, calls, emit, end };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function driverWith(options?: RunDriverOptions) {
  return createRunDriver(createTranscript(), options);
}

describe("run driver phase gate", () => {
  it("starts a compact-only run in the compacting phase and returns to idle after", async () => {
    const fake = fakeAgent();
    const driver = driverWith();
    const running = driver.run(fake.agent, undefined, { compact: true });
    assert.equal(driver.phase, "compacting");
    fake.end();
    await running;
    assert.equal(driver.phase, "idle");
  });

  it("follows compaction_start / compaction_end through the phases", async () => {
    const fake = fakeAgent();
    const driver = driverWith();
    const phases: string[] = [];
    driver.onEvent((event) => {
      if (event.type === "compaction_start" || event.type === "compaction_end") phases.push(`${event.type}:${driver.phase}`);
    });
    const running = driver.run(fake.agent, "hi");
    assert.equal(driver.phase, "running");
    fake.emit({ type: "compaction_start" });
    fake.emit({ type: "compaction_end", compacted: true });
    await tick();
    fake.end();
    await running;
    assert.deepEqual(phases, ["compaction_start:compacting", "compaction_end:running"]);
  });

  it("holds queue() during compaction and flushes it once, in order, on compaction_end", async () => {
    const fake = fakeAgent();
    const driver = driverWith();
    const running = driver.run(fake.agent, "hi");
    fake.emit({ type: "compaction_start" });
    await tick();
    driver.queue("q1");
    driver.steer("s1");
    assert.deepEqual(fake.calls, { steer: [], queue: [], cancel: 0 });
    fake.emit({ type: "compaction_end", compacted: true });
    await tick();
    assert.deepEqual(fake.calls.queue, ["q1", "s1"]);
    assert.deepEqual(fake.calls.steer, [], "a held steer is replayed as a queued message, never steered");
    fake.end();
    const outcome = await running;
    // Never taken by the fake agent, so they come back as leftover exactly once.
    assert.deepEqual(
      outcome.leftover.map((m) => m.text),
      ["q1", "s1"],
    );
  });

  it("does not lose or duplicate held input when the run ends during compaction", async () => {
    const fake = fakeAgent();
    const driver = driverWith();
    const running = driver.run(fake.agent, "hi");
    fake.emit({ type: "compaction_start" });
    await tick();
    driver.steer("held");
    fake.end();
    const outcome = await running;
    assert.deepEqual(fake.calls.queue, []);
    assert.deepEqual(fake.calls.steer, []);
    assert.deepEqual(outcome.leftover, [{ kind: "queue", text: "held" }]);
    assert.equal(driver.phase, "idle");
    // The next run starts clean.
    const next = fakeAgent();
    const second = driver.run(next.agent, "again");
    assert.deepEqual(driver.pending(), []);
    next.end();
    assert.deepEqual((await second).leftover, []);
  });

  it("a failed compaction (compacted: false) still releases the gate", async () => {
    const fake = fakeAgent();
    const driver = driverWith();
    const running = driver.run(fake.agent, "hi");
    fake.emit({ type: "compaction_start" });
    await tick();
    driver.steer("after failure");
    fake.emit({ type: "compaction_end", compacted: false });
    await tick();
    assert.equal(driver.phase, "running");
    assert.deepEqual(fake.calls.queue, ["after failure"]);
    driver.steer("now immediate");
    assert.deepEqual(fake.calls.steer, ["now immediate"]);
    fake.end();
    await running;
  });

  it("keeps input held when the policy still refuses after compaction, and returns it as leftover", async () => {
    const fake = fakeAgent();
    const driver = driverWith({ allowSteer: () => false });
    const running = driver.run(fake.agent, "hi");
    fake.emit({ type: "compaction_start" });
    fake.emit({ type: "compaction_end", compacted: true });
    await tick();
    driver.steer("never immediate");
    fake.end();
    const outcome = await running;
    assert.deepEqual(fake.calls, { steer: [], queue: [], cancel: 0 });
    assert.deepEqual(outcome.leftover, [{ kind: "queue", text: "never immediate" }]);
  });

  it("the policy sees the current phase and can allow only the running phase", async () => {
    const fake = fakeAgent();
    const seen: string[] = [];
    const driver = driverWith({
      allowSteer: (phase) => {
        seen.push(phase);
        return phase === "running";
      },
    });
    const running = driver.run(fake.agent, "hi");
    driver.steer("a");
    fake.emit({ type: "compaction_start" });
    await tick();
    driver.steer("b");
    fake.end();
    await running;
    assert.deepEqual(fake.calls.steer, ["a"]);
    assert.ok(seen.includes("running") && seen.includes("compacting"));
  });

  it("is idle and ignores input before and after a run", async () => {
    const driver = driverWith();
    assert.equal(driver.phase, "idle");
    driver.steer("x");
    driver.queue("y");
    assert.deepEqual(driver.pending(), []);
  });
});
