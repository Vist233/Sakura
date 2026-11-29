// A session log as the updates that rebuild the conversation for `session/load`. It runs the same mapper as a live run (assistant
// text, tool cards), so a loaded conversation looks like the one that was streamed; user messages have no live counterpart and
// become `user_message_chunk`. Pure. Message ids are the log entry ids, so loading twice gives the same ids.
import type { LogEntry, ToolCall } from "../framework.ts";
import { createUpdateMapper } from "./events-to-updates.ts";
import { SNAPSHOT_ENTRY } from "./tool-mapping.ts";
import type { ToolSnapshot } from "./tool-mapping.ts";
import { IMAGE_FILE_ENTRY, IMAGE_SNAPSHOT_ENTRY, imageFileRefs, imageSnapshots } from "./image-snapshot.ts";
import type { ImageFileRef } from "./image-snapshot.ts";
import type { AcpUpdate, ImageBlock } from "./types.ts";

/** The image files the log's tool previews name, for the caller to read before `replayUpdates` (which stays pure). */
export function imageFilesOf(entries: readonly LogEntry[]): ImageFileRef[] {
  return entries.flatMap((entry) => (entry.type === "custom" && entry.customType === IMAGE_FILE_ENTRY ? (imageFileRefs((entry.data as { images?: unknown } | null)?.images) ?? []) : []));
}

/** `images` holds the bytes of the preview files that could be read, by path; a missing one counts as omitted. */
export function replayUpdates(entries: readonly LogEntry[], options: { cwd: string; images?: ReadonlyMap<string, ImageBlock> }): AcpUpdate[] {
  const out: AcpUpdate[] = [];
  let current = "";
  const snapshots = new Map<string, ToolSnapshot>();
  const mapper = createUpdateMapper({ cwd: options.cwd, contextWindow: 0, newId: () => current, snapshot: (id) => snapshots.get(id) });
  const calls = new Map<string, ToolCall>();
  // Logs written by 0.5.7 can use one call id in many turns; each occurrence gets its own card id (`id~2`, ...), the scheme the
  // kernel now uses for new calls, and what follows a call (its snapshots, its result) goes to that occurrence's card.
  const used = new Set<string>();
  // card ids of the last assistant message's calls still waiting for their result, in order, by the id in the log
  let waiting = new Map<string, string[]>();
  const cardOf = (id: string): string => waiting.get(id)?.[0] ?? id;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === SNAPSHOT_ENTRY) {
      const data = entry.data as { callId?: unknown; before?: unknown; after?: unknown } | null;
      if (data && typeof data.callId === "string" && (data.before === null || typeof data.before === "string") && typeof data.after === "string") {
        snapshots.set(cardOf(data.callId), { ...snapshots.get(cardOf(data.callId)), file: { before: data.before, after: data.after } });
      }
    }
    if (entry.type === "custom" && entry.customType === IMAGE_SNAPSHOT_ENTRY) {
      const data = entry.data as { callId?: unknown; images?: unknown; omittedImages?: unknown } | null;
      const images = imageSnapshots(data?.images);
      if (data && typeof data.callId === "string" && images && typeof data.omittedImages === "number" && Number.isSafeInteger(data.omittedImages) && data.omittedImages >= 0) {
        snapshots.set(cardOf(data.callId), { ...snapshots.get(cardOf(data.callId)), images, omittedImages: data.omittedImages });
      }
    }
    if (entry.type === "custom" && entry.customType === IMAGE_FILE_ENTRY) {
      const data = entry.data as { callId?: unknown; images?: unknown; omittedImages?: unknown } | null;
      const refs = imageFileRefs(data?.images);
      if (data && typeof data.callId === "string" && refs && typeof data.omittedImages === "number" && Number.isSafeInteger(data.omittedImages) && data.omittedImages >= 0) {
        const images = refs.flatMap((ref) => options.images?.get(ref.path) ?? []);
        snapshots.set(cardOf(data.callId), { ...snapshots.get(cardOf(data.callId)), images, omittedImages: data.omittedImages + refs.length - images.length });
      }
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    current = entry.id;
    if (message.role === "user") {
      const text = message.content
        .map((part) => (part.type === "text" ? part.text : part.type === "image" ? "[image]" : ""))
        .filter((part) => part !== "")
        .join("\n\n");
      if (text !== "") out.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text }, messageId: entry.id });
    } else if (message.role === "assistant") {
      waiting = new Map();
      const order: string[] = [];
      for (const part of message.content) {
        if (part.type === "text") out.push(...mapper.push({ type: "message_update", delta: part }));
        else if (part.type === "tool_call") {
          // the kernel's scheme (loop.ts): the first free of id, id~2, id~3, ...; also when the kernel itself already wrote id~2
          let id = part.id;
          for (let n = 2; used.has(id); n++) id = `${part.id}~${n}`;
          used.add(id);
          waiting.set(part.id, [...(waiting.get(part.id) ?? []), id]);
          order.push(id);
          calls.set(id, { id, name: part.name, args: part.args });
        }
      }
      const { usage: _reported, ...withoutUsage } = message;
      out.push(...mapper.push({ type: "message_end", message: withoutUsage }));
      for (const id of order) out.push(...mapper.push({ type: "tool_start", call: calls.get(id)! }));
    } else if (message.role === "tool" && message.toolCallId) {
      const id = waiting.get(message.toolCallId)?.shift() ?? message.toolCallId;
      const call = calls.get(id) ?? { id, name: message.toolName ?? "tool", args: {} };
      out.push(...mapper.push({ type: "tool_end", call, result: { content: message.content, ...(message.isError ? { isError: true } : {}) } }));
    }
  }
  return out;
}
