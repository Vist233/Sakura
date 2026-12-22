// What was said since the last consolidation. The position is kept per session (the last entry read), not as one time for all: a session that goes on is
// read on from there, and what is said while a consolidation runs belongs to the next one.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { LogEntry } from "@sakura/kernel";
import { readSession } from "@sakura/session";
import { atomicWrite, MAX_SOURCE_CHARS, spoken } from "./consolidator.ts";
import type { UnreadSources } from "./consolidator.ts";

const READ_FILE = ".consolidate-read.json";
const STATE_FILE = ".consolidate-state.json";
/** The most that a transcript's heading and the space between two take in the request. */
const HEADING = 24;
/** The first consolidation of a project starts with this many of its newest sessions; older ones count as read. */
const FIRST_SESSIONS = 8;

/** The last entry that was read, and the size of the file when all of it had been (then nothing is new while the size is the same). */
interface Position {
  id: string;
  size?: number;
}

interface ReadState {
  /** Entries up to this time count as read in a session without a position. */
  since: number;
  sessions: Record<string, Position>;
}

export interface UnreadOptions {
  /** The memory's directory, where the positions are kept. */
  dir: string;
  /** The session files that belong to this memory, under an id that stays the same. */
  sessions: () => Promise<ReadonlyArray<{ id: string; file: string }>>;
  /** The most characters one read gives. What does not fit is given by the next read. */
  maxChars?: number;
}

export interface UnreadSessions {
  /** How many sessions have something new. */
  count(): Promise<number>;
  read(): Promise<UnreadSources>;
}

interface Unread {
  id: string;
  size: number;
  entries: LogEntry[];
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** The entries of the branch that were written after the position. The order in the file decides, so this also holds when the entry there was undone since. */
function after({ entries, branch }: { entries: LogEntry[]; branch: LogEntry[] }, position: string | undefined, since: number): LogEntry[] {
  const index = position === undefined ? -1 : entries.findIndex((entry) => entry.id === position);
  if (index === -1) return branch.filter((entry) => entry.ts > since);
  const newer = new Set(entries.slice(index + 1));
  return branch.filter((entry) => newer.has(entry));
}

/**
 * The transcripts of the sessions of a project that no consolidation has read yet: each message once, on the branch that was kept. Give `read` to
 * `createMemoryConsolidator` as `readSources`, and `count()` to `consolidate` as `recentSessions`.
 */
export function createUnreadSessions(options: UnreadOptions): UnreadSessions {
  const maxChars = options.maxChars ?? MAX_SOURCE_CHARS;
  const statePath = join(options.dir, READ_FILE);

  async function unread(): Promise<{ state: ReadState; found: Unread[] }> {
    const files: Array<{ id: string; file: string; size: number; mtimeMs: number }> = [];
    for (const session of await options.sessions()) {
      const info = await stat(session.file).catch(() => undefined); // a session with no file yet has said nothing
      if (info) files.push({ ...session, size: info.size, mtimeMs: info.mtimeMs });
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);

    let state = await readJson<ReadState>(statePath);
    if (!state) {
      // an older version kept only the time of the last consolidation
      const last = (await readJson<{ lastConsolidatedAt?: number }>(join(options.dir, STATE_FILE)))?.lastConsolidatedAt;
      state = { since: last ?? files.at(-FIRST_SESSIONS - 1)?.mtimeMs ?? 0, sessions: {} };
    }

    const found: Unread[] = [];
    for (const { id, file, size } of files) {
      const position = state.sessions[id];
      if (position?.size === size) continue;
      const session = await readSession(file).catch(() => undefined); // an unreadable session must not stop the memory of the others
      if (!session) continue;
      // a fork begins with the entries of the session it came from, which are read there
      const entries = after(session, position?.id ?? session.header.forkedFrom?.entry, state.since);
      if (entries.some((entry) => spoken(entry))) found.push({ id, size, entries });
    }
    return { state, found };
  }

  return {
    count: async () => (await unread()).found.length,
    async read() {
      const { state, found } = await unread();
      const positions: Record<string, Position> = {};
      const sources: string[] = [];
      let room = maxChars;
      for (const { id, size, entries } of found) {
        room -= HEADING;
        const lines: string[] = [];
        let last: LogEntry | undefined;
        for (const entry of entries) {
          const line = spoken(entry);
          if (line) {
            // a message larger than a whole read is cut, or it would stop everything after it for good
            const fits = line.length + 1 <= room || (sources.length === 0 && lines.length === 0);
            if (!fits) break;
            lines.push(line.slice(0, Math.max(0, room - 1)));
            room -= line.length + 1;
          }
          last = entry;
        }
        const whole = last === entries.at(-1);
        if (last) positions[id] = { id: last.id, ...(whole ? { size } : {}) };
        if (lines.length > 0) sources.push(lines.join("\n"));
        if (!whole) break;
      }
      return {
        sources,
        commit: () => atomicWrite(statePath, `${JSON.stringify({ since: state.since, sessions: { ...state.sessions, ...positions } } satisfies ReadState)}\n`),
      };
    },
  };
}
