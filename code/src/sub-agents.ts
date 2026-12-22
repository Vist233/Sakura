// A run of the agent and of the sub-agents it started in the background are one piece of work for the person: the run is over when the agent has said its last
// word and none of them works any more. What a sub-agent reports then reaches the agent in the same run, and the screen, exec and an editor need no part in it.
import type { Agent, Event, LimitsPlugin, RunHandle, RunOptions, RunResult, UserInput } from "./framework.ts";

/** How often the wait looks whether a sub-agent has ended. */
const LOOK_MS = 50;

/** The most a list can hold: as many sub-agents as the model asks for. */
export const UNLIMITED = { maxRegistered: Number.POSITIVE_INFINITY, maxRunning: Number.POSITIVE_INFINITY };

export interface TimeLimit {
  seconds: number;
  limits: LimitsPlugin;
}

interface Message {
  kind: "steer" | "queue";
  text: string;
}

/** Whether a sub-agent works, or has ended and the agent has not been told. */
function subAgents(agent: Agent): { working: boolean; ended: boolean } {
  const { signals, watching } = agent.pending();
  return { working: watching.some((label) => label.startsWith("sub-agent ")), ended: signals.some((text) => text.startsWith("Sub-agent ")) };
}

/** The same agent, with runs that end when its sub-agents have. The time limit is one for all of it. */
export function finishWithSubAgents(agent: Agent, time?: TimeLimit): Agent {
  let active: { handle: RunHandle; result: Promise<unknown> } | undefined;

  function run(input?: UserInput, options?: RunOptions): RunHandle {
    const startedAt = Date.now();
    const msLeft = (): number => (time ? time.seconds * 1000 - (Date.now() - startedAt) : Number.POSITIVE_INFINITY);
    time?.limits.update({ maxRunSeconds: time.seconds });
    let current = agent.run(input, options);
    let cancelled = false;
    /** What was said to the agent and has not been taken. */
    const untaken: Message[] = [];

    /** Waits for the news the agent should go on with: a message, or a sub-agent that ended. False when the time is up. */
    async function news(): Promise<boolean> {
      while (!cancelled && untaken.length === 0 && !subAgents(agent).ended) {
        if (msLeft() <= 0) return false;
        await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
      }
      return true;
    }

    async function* follow(): AsyncGenerator<Event, RunResult> {
      while (true) {
        for await (const event of current.events) {
          if (event.type === "message_end" && event.message.role === "user") {
            const text = event.message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
            const index = untaken.findIndex((message) => message.text === text);
            if (index !== -1) untaken.splice(index, 1);
          }
          yield event;
        }
        const result = await current.result;
        const { working, ended } = subAgents(agent);
        if (result.reason === "cancelled" || result.pause === "budget") await agent.stopSubAgents();
        if (result.reason !== "done" || (!working && !ended)) return result;
        const inTime = await news();
        if (cancelled) {
          await agent.stopSubAgents();
          yield { type: "run_end", reason: "cancelled" };
          return { reason: "cancelled" };
        }
        if (!inTime) {
          await agent.stopSubAgents();
          yield { type: "paused", reason: "budget" };
          return { reason: "paused", pause: "budget" };
        }
        time?.limits.update({ maxRunSeconds: Math.max(msLeft(), 1) / 1000 });
        // the first message starts the run and the others are given to it as they were said, so that each is taken (and announced) once
        const first = untaken.shift();
        current = agent.run(first?.text);
        for (const { kind, text } of untaken) current[kind](text);
      }
    }

    // the run goes on whether or not somebody reads its events, as every run does
    const events: Event[] = [];
    let over = false;
    let wake = () => {};
    const result = (async (): Promise<RunResult> => {
      try {
        const steps = follow();
        for (let step = await steps.next(); ; step = await steps.next()) {
          if (step.done) return step.value;
          events.push(step.value);
          wake();
        }
      } catch (error) {
        return { reason: "error", error: error instanceof Error ? error.message : String(error) };
      } finally {
        over = true;
        wake();
      }
    })();
    const tell = (kind: Message["kind"]) => (text: string) => {
      untaken.push({ kind, text });
      current[kind](text);
    };
    const handle: RunHandle = {
      events: {
        async *[Symbol.asyncIterator]() {
          for (let position = 0; ; position++) {
            while (position >= events.length) {
              if (over) return;
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            yield events[position] as Event;
          }
        },
      },
      result,
      steer: tell("steer"),
      queue: tell("queue"),
      cancel: () => {
        cancelled = true;
        current.cancel();
      },
    };
    const mine = { handle, result };
    active = mine;
    void result.then(() => {
      if (active === mine) active = undefined;
    });
    return handle;
  }

  return {
    ...agent,
    run,
    steer: (text) => active?.handle.steer(text),
    queue: (text) => active?.handle.queue(text),
    cancel: () => active?.handle.cancel(),
    close: async () => {
      const last = active;
      last?.handle.cancel();
      await last?.result;
      await agent.close();
    },
  };
}
