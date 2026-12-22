import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Content, LlmClient, Log, LogEntry, ThinkingLevel, Usage } from "@sakura/kernel";

/**
 * Default Method-2 (in-place overwrite) consolidation prompt.
 * Maintains a compact, current-state MEMORY.md by overwriting superseded facts,
 * recording retractions, and excluding transient chatter, opinions, and hypotheticals.
 */
export const DEFAULT_CONSOLIDATION_PROMPT = [
  "You maintain a compact, authoritative MEMORY.md of CURRENT durable facts, preferences, and hard rules for the user and this project.",
  "Read the existing MEMORY.md (if any) and the new session transcripts in chronological order.",
  "Rules:",
  "1. Keep ONLY durable facts, preferences, and standing hard rules about the user or project that are CURRENTLY TRUE.",
  "2. IN-PLACE OVERWRITE: when a later session updates or implicitly replaces an earlier fact (even using different wording), DELETE the outdated value and keep ONLY the latest current state.",
  "3. RETRACTIONS: when a later session cancels, removes, or drops something previously active, explicitly note that it was dropped/cancelled and do NOT list it as active.",
  "4. EXCLUDE transient debugging chatter, one-off commands, teammates' personal setups, opinions, and hypotheticals.",
  "5. Keep the output concise (under 150 lines), structured as clean Markdown bullet points, matching the language of the sessions.",
  "6. Output ONLY the raw Markdown contents of MEMORY.md with no preamble or surrounding code fences.",
].join("\n");

/** How much of the transcripts one consolidation is sent, in characters. */
export const MAX_SOURCE_CHARS = 60_000;

export interface UnreadSources {
  /** One transcript per session with something new, the oldest first. */
  sources: string[];
  /** Counts them as read. */
  commit(): Promise<void>;
}

export interface MemoryConsolidatorOptions {
  /** Model client used to synthesize the updated MEMORY.md. */
  client: LlmClient;
  /**
   * Returns new chronological session transcripts to fold into MEMORY.md; with `commit`, that is called once MEMORY.md has been written, so what was read
   * counts as read only then (see `createUnreadSessions`).
   */
  readSources: () => Promise<readonly string[] | UnreadSources> | readonly string[];
  /** Told what each reply cost, also one that was not used, so that the host can count it. */
  onUsage?: (usage: Usage) => void;
  /** Override the default consolidation system prompt. */
  prompt?: string;
  /** Maximum output tokens for the consolidation reply, reasoning included. Default 8000 (a full index of 200 lines fits). */
  maxOutputTokens?: number;
  /** Thinking level of the request: on, but bounded (a model that reasons spent the whole old 1,200 tokens on it). Default "low". */
  thinking?: ThinkingLevel;
  /** Maximum total characters of source transcripts sent in one consolidation pass. Default 60000. */
  maxSourceChars?: number;
  /** Optional abort signal for cancelling the model call. */
  signal?: AbortSignal;
}

const textOf = (content: readonly Content[]): string =>
  content
    .filter((part): part is Extract<Content, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();

/** What a person or the model said in this entry, as one line of a transcript; undefined for everything else (tool results, notes, pinned messages). */
export function spoken(entry: LogEntry): string | undefined {
  if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")) return undefined;
  const text = textOf(entry.message.content);
  return text ? `${entry.message.role}: ${text}` : undefined;
}

/**
 * Extracts a clean chronological user/assistant transcript from a Sakura session log,
 * skipping tool outputs and pinned system/memory injections so MEMORY.md is never fed back as user input.
 */
export async function extractTranscript(log: Log, options: { maxChars?: number } = {}): Promise<string> {
  const maxChars = options.maxChars ?? 30_000;
  const lines: string[] = [];
  for (const entry of await log.branch()) {
    const line = spoken(entry);
    if (line) lines.push(line);
  }
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return joined.slice(joined.length - maxChars);
}

function stripOuterFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return (match ? match[1]! : trimmed).trim();
}

async function readExistingIndex(indexPath: string): Promise<string> {
  try {
    return (await readFile(indexPath, "utf8")).trim();
  } catch {
    return "";
  }
}

export async function atomicWrite(path: string, content: string): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const tmp = join(parent, `.memory-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Builds a ready-to-use `consolidation.run` handler implementing Method-2 hot-layer
 * in-place overwrite consolidation for `memoryPlugin`.
 */
export function createMemoryConsolidator(
  options: MemoryConsolidatorOptions,
): (context: { dir: string; indexPath: string; reason: "manual" | "cooldown_and_sessions" | "index_threshold"; signal?: AbortSignal }) => Promise<void> {
  const system = options.prompt ?? DEFAULT_CONSOLIDATION_PROMPT;
  const maxTokens = options.maxOutputTokens ?? 8000;
  const thinking = options.thinking ?? "low";
  const maxSourceChars = options.maxSourceChars ?? MAX_SOURCE_CHARS;

  return async ({ indexPath, signal: runSignal }) => {
    const existing = await readExistingIndex(indexPath);
    const read = await options.readSources();
    const { sources, commit } = "sources" in read ? read : { sources: read, commit: undefined };
    const rawSources = sources.map((s) => s.trim()).filter((s) => s.length > 0);
    if (rawSources.length === 0 && existing.length === 0) return;

    let combinedSources = rawSources.map((src, i) => `[Session ${i + 1}]\n${src}`).join("\n\n");
    if (combinedSources.length > maxSourceChars) {
      combinedSources = combinedSources.slice(combinedSources.length - maxSourceChars);
    }

    const parts: string[] = [];
    if (existing) parts.push(`Existing MEMORY.md:\n\n${existing}`);
    if (combinedSources) parts.push(`New chronological sessions:\n\n${combinedSources}`);
    parts.push("Produce the updated, consolidated MEMORY.md now.");

    const signals = [options.signal, runSignal].filter((one): one is AbortSignal => one !== undefined);
    const signal = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
    if (signal.aborted) throw new Error("memory consolidation aborted");
    let output = "";
    let stopReason: string | undefined;
    const stream = options.client.stream(
      {
        system,
        messages: [{ role: "user", content: [{ type: "text", text: parts.join("\n\n---\n\n") }], ts: Date.now() }],
        tools: [],
        maxTokens,
        thinking,
      },
      signal,
    );
    for await (const event of untilAborted(stream, signal)) {
      if (event.type === "restart") {
        output = "";
        stopReason = undefined;
      } else if (event.type === "text_delta") {
        output += event.delta;
      } else if (event.type === "usage") {
        options.onUsage?.(event.usage);
      } else if (event.type === "done") {
        stopReason = event.stop;
      }
    }

    if (signal.aborted) throw new Error("memory consolidation aborted");
    if (stopReason !== "stop") {
      throw new Error(`memory consolidation did not complete cleanly (stop=${stopReason ?? "none"}); refusing to overwrite MEMORY.md`);
    }

    const cleaned = stripOuterFence(output);
    if (cleaned.length === 0) throw new Error("memory consolidation got an empty reply; MEMORY.md is as it was"); // what it was given to read stays unread
    await atomicWrite(indexPath, `${cleaned}\n`);
    await commit?.();
  };
}

/** The events of a stream until the signal fires: a model that ignores the abort cannot keep the caller (a session that is closing) waiting. */
async function* untilAborted<T>(stream: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const iterator = stream[Symbol.asyncIterator]();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error("memory consolidation aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    void Promise.resolve(iterator.return?.()).catch(() => undefined); // not awaited: a stalled stream would hold the caller again
  }
}
