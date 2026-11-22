// Live output of a running command for the terminal and ACP views. Display only: a preview is never written to the log,
// and the tool result stays the authoritative output.
import type { Plugin } from "./framework.ts";
import { TOOL_OUTPUT, MAX_TOOL_PREVIEW } from "./output-preview.ts";

/** At most one preview per command in this time; output in between waits and only the latest is sent. */
export const PREVIEW_INTERVAL_MS = 200;

interface Running {
  command: string;
  last: string;
  sentAt: number;
  pending: string | undefined;
  timer: NodeJS.Timeout | undefined;
}

export function createToolOutputObserver(options: { intervalMs?: number } = {}): { plugin: Plugin; observe(callId: string, output: string): void } {
  const intervalMs = options.intervalMs ?? PREVIEW_INTERVAL_MS;
  const active = new Map<string, Running>();
  let emit: ((data: unknown) => void) | undefined;

  const send = (callId: string, state: Running, text: string) => {
    state.pending = undefined;
    state.sentAt = Date.now();
    if (text === state.last) return;
    state.last = text;
    emit?.({ callId, command: state.command, output: text });
  };

  return {
    plugin: {
      name: TOOL_OUTPUT,
      setup(api) {
        emit = (data) => api.emit(data);
        api.on("tool.run", async (call, next) => {
          if (call.name !== "bash") return next();
          const command = (call.args as { command?: unknown } | null)?.command;
          active.set(call.id, { command: typeof command === "string" ? command.slice(0, MAX_TOOL_PREVIEW) : "", last: "", sentAt: 0, pending: undefined, timer: undefined });
          try {
            return await next();
          } finally {
            // the result follows at once; a preview still waiting would only arrive after it
            clearTimeout(active.get(call.id)?.timer);
            active.delete(call.id);
          }
        });
      },
    },
    observe(callId, output) {
      const state = active.get(callId);
      if (!state) return;
      const text = output.slice(-MAX_TOOL_PREVIEW);
      const wait = state.sentAt + intervalMs - Date.now();
      if (wait <= 0 && state.timer === undefined) return send(callId, state, text);
      state.pending = text;
      state.timer ??= setTimeout(
        () => {
          state.timer = undefined;
          if (active.get(callId) === state && state.pending !== undefined) send(callId, state, state.pending);
        },
        Math.max(0, wait),
      );
    },
  };
}
