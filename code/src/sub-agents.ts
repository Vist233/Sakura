// A run of the agent and of the sub-agents it started in the background are one piece of work for the person: the run is over when the agent has said its last
// word and none of them works any more. What a sub-agent reports then reaches the agent in the same run, and the screen, exec and an editor need no part in it.
import type { Agent, Event, LimitsPlugin, Plugin, RunHandle, RunOptions, RunResult, UserInput } from "./framework.ts";

/** How often the wait looks whether a sub-agent has ended. */
const LOOK_MS = 50;

/** As many sub-agents as the model asks for. */
export const UNLIMITED = { maxRegistered: Number.POSITIVE_INFINITY, maxRunning: Number.POSITIVE_INFINITY };

/** Whether a sub-agent works, or has ended and the agent has not been told. */
function subAgents(agent: Agent): { working: boolean; ended: boolean } {
  const { signals, watching } = agent.pending();
  return { working: watching.some((label) => label.startsWith("sub-agent ")), ended: signals.some((text) => text.startsWith("Sub-agent ")) };
}

export interface SubAgentWait {
  /** For the agent (not for its sub-agents). It pauses a run in which the agent has nothing more to say but waits for sub-agents, before its goal is checked. */
  plugin: Plugin;
  /** The same agent, with runs that go on until its sub-agents have ended. `limits` has one clock for all of it. */
  wrap(agent: Agent, limits?: LimitsPlugin): Agent;
}

export function waitForSubAgents(): SubAgentWait {
  let waits = (): boolean => false;
  return {
    plugin: {
      name: "wait-for-sub-agents",
      setup: (api) => api.on("turn.end", ({ toolCallCount }) => (toolCallCount === 0 && waits() ? { pause: "input" } : undefined)),
    },
    wrap(agent, limits) {
      waits = () => {
        const { working, ended } = subAgents(agent);
        return working || ended;
      };
      return finishing(agent, limits);
    },
  };
}

function finishing(agent: Agent, limits: LimitsPlugin | undefined): Agent {
  let active: RunHandle | undefined;

  function run(input?: UserInput, options?: RunOptions): RunHandle {
    let current = agent.run(input, options);
    let cancelled = false;
    /** What was said to the agent and has not been taken. */
    const untaken: string[] = [];
    const events = eventList();

    /** One run of the agent. Its pause to wait is not shown: for whoever follows the events it is all one run. */
    async function one(first: boolean): Promise<RunResult> {
      let end: Event | undefined;
      for await (const event of current.events) {
        if (event.type === "message_end" && event.message.role === "user") {
          const index = untaken.indexOf(event.message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
          if (index !== -1) untaken.splice(index, 1);
        }
        if (event.type === "run_end") end = event;
        else if (!(event.type === "paused" && event.reason === "input") && (first || event.type !== "run_start")) events.push(event);
      }
      const result = await current.result;
      if (result.pause !== "input" && end) events.push(end);
      return result;
    }

    async function all(): Promise<RunResult> {
      let result = await one(true);
      while (result.pause === "input") {
        // the agent goes on when it is told something: a message, that a sub-agent ended, or what a plugin put in the log in the same turn (to ask an empty reply again)
        const asked = (await agent.log.branch()).findLast((entry) => entry.type === "message")?.message.role === "user";
        while (!asked && !cancelled && untaken.length === 0 && !subAgents(agent).ended && limits?.remainingMs() !== 0) await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
        if (cancelled || limits?.remainingMs() === 0) {
          result = cancelled ? { reason: "cancelled" } : { reason: "paused", pause: "budget" };
          if (!cancelled) events.push({ type: "paused", reason: "budget" });
          events.push({ type: "run_end", reason: result.reason });
          break;
        }
        limits?.continueRun();
        current = agent.run();
        for (const text of untaken) current.steer(text);
        result = await one(false);
      }
      // nobody waits for them after a run that failed or was stopped, and nothing could stop them then
      if (result.reason !== "done") await agent.stopSubAgents();
      return result;
    }

    const result = all()
      .catch((error: unknown): RunResult => ({ reason: "error", error: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        events.end();
        if (active === handle) active = undefined;
      });
    const tell = (kind: "steer" | "queue") => (text: string) => {
      untaken.push(text);
      current[kind](text);
    };
    const handle: RunHandle = {
      events: events.iterable,
      result,
      steer: tell("steer"),
      queue: tell("queue"),
      cancel: () => {
        cancelled = true;
        current.cancel();
      },
    };
    active = handle;
    return handle;
  }

  return {
    ...agent,
    run,
    steer: (text) => active?.steer(text),
    queue: (text) => active?.queue(text),
    cancel: () => active?.cancel(),
    close: async () => {
      const last = active;
      last?.cancel();
      await last?.result;
      await agent.close();
    },
  };
}

/** The events of a run, kept for whoever reads them, now or later: the run does not wait for its reader. */
function eventList(): { push(event: Event): void; end(): void; iterable: AsyncIterable<Event> } {
  const events: Event[] = [];
  let ended = false;
  let wake = () => {};
  async function* iterate(): AsyncGenerator<Event> {
    for (let position = 0; ; position++) {
      while (position >= events.length) {
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      yield events[position] as Event;
    }
  }
  return {
    push(event) {
      events.push(event);
      wake();
    },
    end() {
      ended = true;
      wake();
    },
    iterable: { [Symbol.asyncIterator]: iterate },
  };
}
