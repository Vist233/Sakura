import type { EventTransform, LlmEvent } from "@sakura/kernel";

/** Where to start holding text back: the end of `text` could be the beginning of a placeholder that is not complete yet. */
function holdBackFrom(text: string): number {
  const last = text.lastIndexOf("{");
  if (last === -1) return text.length;
  const start = last > 0 && text[last - 1] === "{" ? last - 1 : last;
  const tail = text.slice(start);
  return tail.length <= 80 && /^\{(?:\{[A-Za-z0-9_]*\}?)?$/.test(tail) ? start : text.length;
}

function restoreDeep(value: unknown, restore: (text: string) => string): unknown {
  if (typeof value === "string") return restore(value);
  if (Array.isArray(value)) return value.map((item) => restoreDeep(item, restore));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, restoreDeep(inner, restore)]));
  return value;
}

/**
 * Puts the real values back into the model's reply while it streams. A placeholder can arrive split across
 * pieces, so text that might be the start of one is held back until it is complete or clearly is not one.
 * `onRestored` hears of each whole text that changed, as it is now and as the model wrote it: the next request holds the real one, and a
 * simple password in it could not be found again.
 */
export function createRestorer(restore: (text: string) => string, onRestored: (real: string, written: string) => void = () => {}): EventTransform {
  let pending = "";
  let written = "";
  const restoreWhole = (text: string): string => {
    const real = restore(text);
    if (real !== text) onRestored(real, text);
    return real;
  };
  const endText = () => {
    restoreWhole(written);
    written = "";
  };
  return {
    push(event: LlmEvent): LlmEvent[] {
      if (event.type === "text_delta") {
        pending += event.delta;
        written += event.delta;
        const cut = holdBackFrom(pending);
        const ready = pending.slice(0, cut);
        pending = pending.slice(cut);
        return ready ? [{ type: "text_delta", delta: restore(ready) }] : [];
      }
      endText();
      if (event.type === "tool_call") return [{ type: "tool_call", call: { ...event.call, args: restoreDeep(event.call.args, restoreWhole) } }];
      return [event];
    },
    flush(): LlmEvent[] {
      endText();
      const rest = pending;
      pending = "";
      return rest ? [{ type: "text_delta", delta: restore(rest) }] : [];
    },
  };
}
