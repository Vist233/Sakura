// Exact details of retrying: what is already delivered is never asked again, and the wait that a server asks for is honoured up to a limit that is itself allowed.
import { describe, expect, it } from "vitest";
import { ProviderError } from "@sakura/kernel";
import type { LlmEvent } from "@sakura/kernel";
import { defaultRetry, withRetry } from "../src/chat/retry.ts";

const policy = (waits: number[] = []) => ({ ...defaultRetry, maxRetries: 3, sleep: async (ms: number) => void waits.push(ms), random: () => 0 });
const drain = async (source: AsyncIterable<LlmEvent>): Promise<{ events: LlmEvent[]; error?: unknown }> => {
  const events: LlmEvent[] = [];
  try {
    for await (const event of source) events.push(event);
    return { events };
  } catch (error) {
    return { events, error };
  }
};

describe("what was delivered is not asked again", () => {
  for (const delivered of [
    { name: "a tool call", event: { type: "tool_call", call: { id: "c", name: "t", args: {} } } as LlmEvent },
    { name: "a tool call that was cut off", event: { type: "tool_call_truncated", id: "c", name: "t" } as LlmEvent },
    { name: "the end of the reply", event: { type: "done", stop: "stop" } as LlmEvent },
  ]) {
    it(`after ${delivered.name} a failure is the failure: no second attempt (it would do the same work twice)`, async () => {
      let attempts = 0;
      const attempt = async function* (): AsyncGenerator<LlmEvent> {
        attempts++;
        yield delivered.event;
        throw new ProviderError("overloaded", "busy", 503);
      };
      const { error } = await drain(withRetry(attempt, policy(), new AbortController().signal));
      expect(error).toBeInstanceOf(ProviderError);
      expect(attempts).toBe(1);
    });
  }

  it("a failure before anything was delivered is tried again", async () => {
    let attempts = 0;
    const attempt = async function* (): AsyncGenerator<LlmEvent> {
      attempts++;
      if (attempts < 3) throw new ProviderError("overloaded", "busy", 503);
      yield { type: "done", stop: "stop" } as LlmEvent;
    };
    const { events } = await drain(withRetry(attempt, policy(), new AbortController().signal));
    expect(attempts).toBe(3);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });
});

describe("the wait that a server asks for", () => {
  const failing = (retryAfterMs: number) => {
    let attempts = 0;
    return {
      get attempts() {
        return attempts;
      },
      attempt: async function* (): AsyncGenerator<LlmEvent> {
        attempts++;
        if (attempts === 1) throw new ProviderError("rate_limit", "slow down", 429, retryAfterMs);
        yield { type: "done", stop: "stop" } as LlmEvent;
      },
    };
  };
  it("exactly the limit is honoured: it waits that long and tries again", async () => {
    const waits: number[] = [];
    const run = failing(defaultRetry.maxServerDelayMs);
    await drain(withRetry(run.attempt, policy(waits), new AbortController().signal));
    expect(run.attempts).toBe(2);
    expect(waits).toEqual([defaultRetry.maxServerDelayMs]);
  });
  it("more than the limit is not honoured: the error is given back at once", async () => {
    const run = failing(defaultRetry.maxServerDelayMs + 1);
    const { error } = await drain(withRetry(run.attempt, policy(), new AbortController().signal));
    expect(error).toBeInstanceOf(ProviderError);
    expect(run.attempts).toBe(1);
  });
});
