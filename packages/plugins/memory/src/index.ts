import { createHash } from "node:crypto";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Environment, Log, Plugin } from "@sakura/kernel";

export interface ConsolidationOptions {
  /** Callback that performs the actual memory consolidation (e.g., spawns a detached runner). */
  run: (context: { dir: string; indexPath: string; reason: "manual" | "cooldown_and_sessions" | "index_threshold" }) => Promise<void> | void;
  /** Minimum milliseconds between automatic runs when triggered by session count. Default 24 hours. */
  cooldownMs?: number;
  /** Minimum recent sessions required alongside the cooldown gate. Default 5. */
  minSessions?: number;
  /** Trigger consolidation when MEMORY.md exceeds this many lines. Default 180. */
  lineThreshold?: number;
  /** Trigger consolidation when MEMORY.md exceeds this many UTF-8 bytes. Default 20 KB. */
  byteThreshold?: number;
  /** Stale lockfile expiry in milliseconds. Default 10 minutes. */
  lockTimeoutMs?: number;
  /** Clock override for deterministic tests. Default Date.now. */
  now?: () => number;
}

export interface ConsolidationStatus {
  due: boolean;
  reason: "cooldown_and_sessions" | "index_threshold" | "locked" | "not_due" | "no_handler";
  locked: boolean;
  cooldownRemainingMs: number;
  recentSessions: number;
  indexLines: number;
  indexBytes: number;
  lastConsolidatedAt?: number;
}

export interface ConsolidationResult {
  ran: boolean;
  reason: "manual" | "cooldown_and_sessions" | "index_threshold" | "locked" | "not_due" | "no_handler";
  status: ConsolidationStatus;
}

export interface MemoryOptions {
  /** Directory holding the memory index and topic files. */
  dir: string;
  /** Name of the index file inside `dir`. Default "MEMORY.md". */
  indexFile?: string;
  /** Maximum lines read from the index file. Default 200. */
  maxLines?: number;
  /** Maximum UTF-8 bytes read from the index file. Default 25 KB. */
  maxBytes?: number;
  /** Optional gated lazy + manual consolidation configuration. */
  consolidation?: ConsolidationOptions;
}

export interface MemoryPlugin extends Plugin {
  /**
   * Reads the memory index again and, if its bounded content changed, appends a new pinned message
   * replacing earlier memory injections. Called after compaction and available for manual refreshes.
   */
  reload(context: { log: Log; env: Environment }): Promise<boolean>;
  /** Inspects the current consolidation gates and cooldown countdown without side effects. */
  consolidationStatus(input?: { recentSessions?: number }): Promise<ConsolidationStatus>;
  /**
   * Single entry point for both seamless gated consolidation (`force: false`) and manual runs
   * (`force: true`). Always guards execution with an atomic lockfile inside `dir`.
   */
  consolidate(input?: { force?: boolean; recentSessions?: number }): Promise<ConsolidationResult>;
}

const CUSTOM_TYPE = "memory_index";
const DEFAULT_INDEX_FILE = "MEMORY.md";
const DEFAULT_MAX_LINES = 200;
const DEFAULT_MAX_BYTES = 25 * 1024;
const DEFAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MIN_SESSIONS = 5;
const DEFAULT_LINE_THRESHOLD = 180;
const DEFAULT_BYTE_THRESHOLD = 20 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const LOCK_FILE = ".consolidate.lock";
const STATE_FILE = ".consolidate-state.json";
const REPLACE_PREFIX = "This memory index replaces all earlier memory index messages.\n\n";

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
}

function truncateContent(bytes: Uint8Array, maxLines: number, maxBytes: number): { text: string; note: string } {
  const byteCut = bytes.length > maxBytes;
  const decoded = new TextDecoder().decode(byteCut ? bytes.subarray(0, maxBytes) : bytes);
  const lines = decoded.split(/\r?\n/);
  const lineCut = lines.length > maxLines;
  const text = (lineCut ? lines.slice(0, maxLines).join("\n") : decoded).trim();
  const reasons: string[] = [];
  if (lineCut) reasons.push(`${maxLines} lines`);
  if (byteCut) reasons.push(`${maxBytes} bytes`);
  const note = reasons.length > 0 ? `\n\n[The memory index was cut after ${reasons.join(" and ")}. Read the file directly or open linked topic files for the rest.]` : "";
  return { text, note };
}

async function readIndexMetrics(indexPath: string): Promise<{ lines: number; bytes: number }> {
  try {
    const raw = await readFile(indexPath);
    if (raw.length === 0) return { lines: 0, bytes: 0 };
    const text = raw.toString("utf8");
    return { lines: text.split(/\r?\n/).length, bytes: raw.length };
  } catch {
    return { lines: 0, bytes: 0 };
  }
}

async function readLastConsolidatedAt(statePath: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as { lastConsolidatedAt?: unknown };
    return typeof parsed.lastConsolidatedAt === "number" && Number.isFinite(parsed.lastConsolidatedAt) ? parsed.lastConsolidatedAt : undefined;
  } catch {
    return undefined;
  }
}

async function isLockActive(lockPath: string, nowMs: number, lockTimeoutMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    const raw = await readFile(lockPath, "utf8").catch(() => "");
    const parsed = Number(raw.trim());
    const lockTs = Number.isFinite(parsed) && parsed > 0 ? parsed : info.mtimeMs;
    return nowMs - lockTs < lockTimeoutMs;
  } catch {
    return false;
  }
}

async function acquireLock(dir: string, lockPath: string, nowMs: number, lockTimeoutMs: number): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(`${nowMs}\n`, "utf8");
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await isLockActive(lockPath, nowMs, lockTimeoutMs)) return false;
      await rm(lockPath, { force: true });
    }
  }
  return false;
}

/**
 * Deterministic, collision-resistant directory name for a project path: a short sanitized basename
 * followed by a hash of the resolved path.
 */
export function projectMemoryKey(cwd: string): string {
  const normalized = resolve(cwd);
  const base = basename(normalized)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return base ? `${base}-${hash}` : hash;
}

/**
 * Loads a bounded file-based memory index (MEMORY.md by default) into the conversation as a pinned
 * message once, and refreshes it after compaction when the file changes. Optionally coordinates
 * gated lazy and manual memory consolidation behind an atomic lockfile.
 */
export function memoryPlugin(options: MemoryOptions): MemoryPlugin {
  const dir = options.dir.trim();
  if (dir === "") throw new RangeError("dir must be a non-empty path");
  const indexFile = options.indexFile ?? DEFAULT_INDEX_FILE;
  if (indexFile.trim() === "") throw new RangeError("indexFile must be a non-empty file name");
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  assertPositiveInteger("maxLines", maxLines);
  assertPositiveInteger("maxBytes", maxBytes);

  const cfg = options.consolidation;
  const cooldownMs = cfg?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const minSessions = cfg?.minSessions ?? DEFAULT_MIN_SESSIONS;
  const lineThreshold = cfg?.lineThreshold ?? DEFAULT_LINE_THRESHOLD;
  const byteThreshold = cfg?.byteThreshold ?? DEFAULT_BYTE_THRESHOLD;
  const lockTimeoutMs = cfg?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const now = cfg?.now ?? Date.now;
  if (cfg) {
    assertPositiveInteger("cooldownMs", cooldownMs);
    assertPositiveInteger("minSessions", minSessions);
    assertPositiveInteger("lineThreshold", lineThreshold);
    assertPositiveInteger("byteThreshold", byteThreshold);
    assertPositiveInteger("lockTimeoutMs", lockTimeoutMs);
  }

  const indexPath = join(dir, indexFile);
  const lockPath = join(dir, LOCK_FILE);
  const statePath = join(dir, STATE_FILE);

  async function load(env: Environment): Promise<string | undefined> {
    const info = await env.stat(indexPath);
    if (!info?.isFile) return undefined;
    const bytes = await env.readFile(indexPath);
    const { text, note } = truncateContent(bytes, maxLines, maxBytes);
    if (text === "") return undefined;
    return `Memory index from ${indexPath} (directory: ${dir}):\n\n${text}${note}`;
  }

  const pinnedTexts = async (log: Log): Promise<string[]> =>
    (await log.branch()).flatMap((entry) =>
      entry.type === "custom_message" && entry.customType === CUSTOM_TYPE ? [entry.content.map((part) => (part.type === "text" ? part.text : "")).join("")] : [],
    );

  async function reloadMemory({ log, env }: { log: Log; env: Environment }): Promise<boolean> {
    const earlier = await pinnedTexts(log);
    const text = await load(env);
    if (text === undefined || text === earlier.at(-1)?.replace(REPLACE_PREFIX, "")) return false;
    await log.append({
      type: "custom_message",
      customType: CUSTOM_TYPE,
      pinned: true,
      content: [{ type: "text", text: `${REPLACE_PREFIX}${text}` }],
    });
    return true;
  }

  async function consolidationStatus(input?: { recentSessions?: number }): Promise<ConsolidationStatus> {
    const recentSessions = input?.recentSessions ?? 0;
    const nowMs = now();
    const [metrics, lastConsolidatedAt, locked] = await Promise.all([readIndexMetrics(indexPath), readLastConsolidatedAt(statePath), isLockActive(lockPath, nowMs, lockTimeoutMs)]);
    const cooldownRemainingMs = lastConsolidatedAt === undefined ? 0 : Math.max(0, cooldownMs - (nowMs - lastConsolidatedAt));
    const base = {
      locked,
      cooldownRemainingMs,
      recentSessions,
      indexLines: metrics.lines,
      indexBytes: metrics.bytes,
      ...(lastConsolidatedAt !== undefined ? { lastConsolidatedAt } : {}),
    };
    if (!cfg) return { due: false, reason: "no_handler", ...base };
    if (locked) return { due: false, reason: "locked", ...base };
    if (metrics.lines > lineThreshold || metrics.bytes > byteThreshold) return { due: true, reason: "index_threshold", ...base };
    if (cooldownRemainingMs === 0 && recentSessions >= minSessions) return { due: true, reason: "cooldown_and_sessions", ...base };
    return { due: false, reason: "not_due", ...base };
  }

  async function consolidate(input?: { force?: boolean; recentSessions?: number }): Promise<ConsolidationResult> {
    const status = await consolidationStatus({ ...(input?.recentSessions !== undefined ? { recentSessions: input.recentSessions } : {}) });
    if (!cfg) return { ran: false, reason: "no_handler", status };
    const force = input?.force === true;
    if (!force && !status.due) return { ran: false, reason: status.reason, status };

    const nowMs = now();
    if (!(await acquireLock(dir, lockPath, nowMs, lockTimeoutMs))) {
      return { ran: false, reason: "locked", status: { ...status, due: false, locked: true, reason: "locked" } };
    }
    const triggerReason: "manual" | "cooldown_and_sessions" | "index_threshold" = force ? "manual" : status.reason === "index_threshold" ? "index_threshold" : "cooldown_and_sessions";
    try {
      await cfg.run({ dir, indexPath, reason: triggerReason });
      await writeFile(statePath, JSON.stringify({ lastConsolidatedAt: now() }), "utf8");
    } finally {
      await rm(lockPath, { force: true });
    }
    const after = await consolidationStatus({ ...(input?.recentSessions !== undefined ? { recentSessions: input.recentSessions } : {}) });
    return { ran: true, reason: triggerReason, status: after };
  }

  return {
    name: "memory",
    compensates: "models start every session without persistent notes from earlier sessions",
    setup: () => undefined,
    async prepare({ log, env }) {
      if ((await pinnedTexts(log)).length > 0) return;
      const text = await load(env);
      if (text) await log.append({ type: "custom_message", customType: CUSTOM_TYPE, pinned: true, content: [{ type: "text", text }] });
    },
    async afterCompaction(context) {
      await reloadMemory(context);
    },
    reload: (context) => reloadMemory(context),
    consolidationStatus,
    consolidate,
  };
}
