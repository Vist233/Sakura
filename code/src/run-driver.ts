// Drives one agent run at a time: feeds the framework's events to the transcript and to listeners, and keeps track of the
// messages the user sent while the agent was working (steered ones are delivered before the next model request, queued ones
// when the agent would stop).
import type { Agent, Event, RunOptions, RunResult, UserInput } from "./framework.ts";
import type { Transcript } from "./transcript.ts";
import { textOf } from "./transcript.ts";

export type PendingKind = "steer" | "queue";
export type RunPhase = "idle" | "running" | "compacting";

export interface RunDriverOptions {
  /** Whether immediate `steer()` is allowed in the current run phase. Defaults to holding input during compaction until `compaction_end`. */
  allowSteer?: (phase: RunPhase) => boolean;
}

export interface PendingMessage {
  kind: PendingKind;
  text: string;
}

export interface RunDriver {
  readonly working: boolean;
  /** Current lifecycle phase of the active run, observed from kernel events. */
  readonly phase: RunPhase;
  /** Messages sent during the run that the agent has not taken yet. */
  pending(): readonly PendingMessage[];
  /** Runs to the end. Messages that were never taken are returned in `leftover` for the caller to send as a new run. */
  run(agent: Agent, input: UserInput | undefined, options?: RunOptions): Promise<RunOutcome>;
  steer(text: string): void;
  queue(text: string): void;
  cancel(): void;
  /** Raw framework events, for the JSON output. */
  onEvent(listener: (event: Event) => void): () => void;
  /** Called whenever working/pending changes. */
  onChange(listener: () => void): () => void;
}

export interface RunOutcome {
  result: RunResult;
  leftover: PendingMessage[];
}

export function createRunDriver(transcript: Transcript, options: RunDriverOptions = {}): RunDriver {
  const allowSteer = options.allowSteer ?? ((phase: RunPhase) => phase !== "compacting");
  let working = false;
  let phase: RunPhase = "idle";
  let current: { agent: Agent } | undefined;
  let pending: PendingMessage[] = [];
  let deferred: string[] = [];
  const eventListeners = new Set<(event: Event) => void>();
  const changeListeners = new Set<() => void>();
  const changed = () => {
    for (const listener of changeListeners) listener();
  };

  function flushDeferred(): void {
    if (!current || deferred.length === 0) return;
    for (const text of deferred.splice(0)) current.agent.queue(text);
  }

  /** The kernel announces a steered or queued message with a user `message_end` when it takes it. */
  function delivered(event: Event): void {
    if (event.type !== "message_end" || event.message.role !== "user") return;
    const text = textOf(event.message.content);
    const index = pending.findIndex((item) => item.text === text);
    if (index !== -1) {
      pending.splice(index, 1);
      changed();
    }
  }

  return {
    get working() {
      return working;
    },
    get phase() {
      return phase;
    },
    pending: () => pending,
    async run(agent, input, runOptions) {
      working = true;
      phase = runOptions?.compact ? "compacting" : "running";
      pending = [];
      deferred = [];
      current = { agent };
      changed();
      const handle = agent.run(input, runOptions);
      try {
        for await (const event of handle.events) {
          if (event.type === "compaction_start") {
            phase = "compacting";
            changed();
          } else if (event.type === "compaction_end") {
            phase = "running";
            if (allowSteer(phase)) flushDeferred();
            changed();
          }
          transcript.apply(event);
          for (const listener of eventListeners) listener(event);
          delivered(event);
        }
        const result = await handle.result;
        const leftover = pending;
        pending = [];
        return { result, leftover };
      } finally {
        working = false;
        phase = "idle";
        deferred = [];
        current = undefined;
        changed();
      }
    },
    steer(text) {
      if (!working || !current) return;
      if (!allowSteer(phase)) {
        pending.push({ kind: "queue", text });
        deferred.push(text);
        changed();
        return;
      }
      pending.push({ kind: "steer", text });
      current.agent.steer(text);
      changed();
    },
    queue(text) {
      if (!working || !current) return;
      pending.push({ kind: "queue", text });
      if (!allowSteer(phase)) deferred.push(text);
      else current.agent.queue(text);
      changed();
    },
    cancel: () => current?.agent.cancel(),
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
  };
}
