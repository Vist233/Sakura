export { createMemoryLog } from "./memory-log.ts";
export type { LogOptions, RewindableLog } from "./memory-log.ts";
export { openFileLog, readSession } from "./file-log.ts";
export { forkLog } from "./fork.ts";
export type { ForkOptions } from "./fork.ts";
export type { FileLog, SessionHeader } from "./file-log.ts";
export { readLock, releaseLock, takeLock } from "./file-lock.ts";
export type { IsStale, LockBody } from "./file-lock.ts";

import type { Environment, Log } from "@sakura/kernel";

/** A resumed session may have a different set of readable files. Replace obsolete
 * indexes in the model context while preserving the append-only audit trail. */
export function pinnedIndex(customType: string, prefix: string, load: (env: Environment) => Promise<string | undefined>) {
  const cache = new WeakMap<Log, string | undefined>();
  async function sync(log: Log, text: string | undefined): Promise<boolean> {
    const entries = await log.branch();
    const withdrawn = new Set(entries.flatMap((entry) => (entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [])));
    const previous = entries.flatMap((entry) => (entry.type === "custom_message" && entry.customType === customType && !withdrawn.has(entry.id) ? [entry] : []));
    const last = previous
      .at(-1)
      ?.content.map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    if (previous.length === 1 && last?.replace(prefix, "") === text) return false;
    if (text) {
      await log.append({ type: "custom_message", customType, pinned: true, content: [{ type: "text", text: previous.length ? prefix + text : text }] });
    }
    for (const entry of previous) await log.append({ type: "context_edit", targetId: entry.id, replacement: null });
    return !!text;
  }
  async function reload({ log, env }: { log: Log; env: Environment }) {
    const text = await load(env);
    cache.set(log, text);
    return sync(log, text);
  }
  return {
    async prepare({ log, env }: { log: Log; env: Environment }) {
      // Undo can rewind past a previous withdrawal without changing the log object.
      if (cache.has(log)) await sync(log, cache.get(log));
      else await reload({ log, env });
    },
    async afterCompaction(context: { log: Log; env: Environment }) {
      await reload(context);
    },
    reload,
  };
}
