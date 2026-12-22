import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LogEntry } from "@sakura/kernel";
import { releaseLock, takeLock } from "./file-lock.ts";
import { createLog } from "./log-core.ts";
import type { LogOptions, RewindableLog } from "./log-core.ts";
import { createTree } from "./tree.ts";

const FORMAT_VERSION = 1;

export interface SessionHeader {
  type: "header";
  version: number;
  id: string;
  cwd: string;
  ts: number;
  /** Set on a session that was made by forking another: the entry it was copied up to, and the session it came from when that is known. */
  forkedFrom?: { entry: string; session?: string };
}

export interface FileLog extends RewindableLog {
  header: SessionHeader;
  /** Releases the single-writer lock. */
  close(): Promise<void>;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * When a process started (field 22 of `/proc/<pid>/stat`). A pid alone is not an identity: a container hands the same low pids to its
 * own daemons after a restart, so a lock from the previous run looked held by a live process forever. Undefined without /proc (macOS),
 * and there the lock keeps its old pid-only meaning.
 */
function startTimeOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function lockBody(): string {
  const started = startTimeOf(process.pid);
  return started === undefined ? String(process.pid) : `${process.pid} ${started}`;
}

/** On a disk without hard links a lock is empty until its holder has written it. One that is still empty after this long was left by a process that died in between. */
const EMPTY_LOCK_MS = 10_000;

/** The session's lock: held while its process lives (and, where there is /proc, is the same process: a reused pid is not the holder). */
async function acquireLock(lockPath: string, mine: string): Promise<void> {
  const held = await takeLock(lockPath, mine, ({ body, mtimeMs }) => {
    // taken for dead at once, it was removed under a living holder, and those who saw it empty and those who saw it whole did not compete for the same claim
    if (body === "") return Date.now() - mtimeMs > EMPTY_LOCK_MS;
    const [pidText = "", recorded] = body.trim().split(/\s+/);
    const owner = Number.parseInt(pidText, 10);
    const alive = Number.isFinite(owner) && isProcessAlive(owner);
    // The recorded start time tells the original process from an unrelated one that got the same pid after a restart.
    return !(alive && (recorded === undefined || startTimeOf(owner) === recorded));
  });
  if (!held.taken) throw new Error(`session is already open in ${held.holder === "" ? "another process" : `process ${Number.parseInt(held.holder, 10)}`}`);
}

interface Parsed {
  header: SessionHeader;
  entries: LogEntry[];
  /** Byte length of the valid part of the file (everything after it is a torn write). */
  validBytes: number;
  /** Where the conversation was rewound to after the last entry, if it was (null is the very start). */
  rewoundTo?: string | null;
}

/** A line that is not an entry: the end of the conversation moved back. The entry that follows it carries the same information; this line is for when none does. */
interface RewindLine {
  type: "rewind";
  to: string | null;
}

function parseFile(text: string): Parsed {
  const lines = text.split("\n");
  const complete = lines.slice(0, -1); // the last piece has no trailing newline: it is empty or a torn write
  let header: SessionHeader | undefined;
  const entries: LogEntry[] = [];
  let rewoundTo: string | null | undefined;
  let validBytes = 0;
  for (const [index, line] of complete.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`corrupt session file: line ${index + 1} is not valid JSON`);
    }
    if (index === 0) {
      header = value as SessionHeader;
      if (header.type !== "header") throw new Error("corrupt session file: first line is not a header");
      if (header.version > FORMAT_VERSION) throw new Error(`session file version ${header.version} is newer than supported`);
    } else if ((value as { type?: unknown }).type === "rewind") {
      rewoundTo = (value as RewindLine).to;
    } else {
      entries.push(value as LogEntry);
      rewoundTo = undefined;
    }
    validBytes += Buffer.byteLength(line) + 1;
  }
  if (!header) throw new Error("corrupt session file: missing header");
  return { header, entries, validBytes, ...(rewoundTo !== undefined ? { rewoundTo } : {}) };
}

/** The entries as a tree whose end is where the file says it is (a rewind that nothing followed is a line of its own). */
function treeOf({ entries, rewoundTo }: Parsed): ReturnType<typeof createTree> {
  const tree = createTree(entries);
  if (rewoundTo !== undefined && (rewoundTo === null || entries.some((entry) => entry.id === rewoundTo))) tree.moveLeaf(rewoundTo);
  return tree;
}

/**
 * Reads a session without opening it: its header, every entry in the order written, and the current branch (what was undone is not on it). It takes no lock and changes nothing, so it also
 * works while another process has the session open; it then gives what was written so far.
 */
export async function readSession(path: string): Promise<{ header: SessionHeader; entries: LogEntry[]; branch: LogEntry[] }> {
  const parsed = parseFile(await readFile(path, "utf8"));
  return { header: parsed.header, entries: parsed.entries, branch: treeOf(parsed).branch() };
}

/**
 * One JSONL file per session: a header line, then one complete entry per line.
 * Only one process may hold a session open; a torn last line from a crash is discarded on open.
 */
export async function openFileLog(path: string, options: LogOptions & { cwd?: string } = {}): Promise<FileLog> {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => randomUUID().replaceAll("-", "").slice(0, 16));
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  const mine = lockBody();
  await acquireLock(lockPath, mine);

  let header: SessionHeader;
  let tree: ReturnType<typeof createTree>;
  let size: number; // bytes of the file that are known to be good
  try {
    const existing = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing === undefined || existing === "") {
      header = { type: "header", version: FORMAT_VERSION, id: newId(), cwd: options.cwd ?? process.cwd(), ts: now() };
      const line = `${JSON.stringify(header)}\n`;
      await writeFile(path, line);
      tree = createTree([]);
      size = Buffer.byteLength(line);
    } else {
      const parsed = parseFile(existing);
      header = parsed.header;
      tree = treeOf(parsed);
      size = parsed.validBytes;
      if (size < Buffer.byteLength(existing)) await truncate(path, size);
    }
  } catch (error) {
    await releaseLock(lockPath, mine);
    throw error;
  }

  // A write that fails can leave half a line behind. The next write first cuts the file back to what is known to be good, so that half line
  // never ends up in the middle of the file where it would make the whole session unreadable.
  let damaged = false;
  let closed = false;
  async function write(line: string): Promise<void> {
    try {
      if (damaged) {
        await truncate(path, size);
        damaged = false;
      }
      await appendFile(path, line);
      size += Buffer.byteLength(line);
    } catch (error) {
      damaged = true;
      throw error;
    }
  }
  const log = createLog(
    tree,
    {
      saveEntry: (entry) => write(`${JSON.stringify(entry)}\n`),
      saveRewind: (to) => write(`${JSON.stringify({ type: "rewind", to } satisfies RewindLine)}\n`),
    },
    options,
  );
  return {
    header,
    // after the lock is given back the file may be another process's
    append: (body) => (closed ? Promise.reject(new Error("the session is closed")) : log.append(body)),
    branch: log.branch,
    project: log.project,
    rewindTo(entryId) {
      if (closed) throw new Error("the session is closed");
      log.rewindTo(entryId);
    },
    leaf: log.leaf,
    async close() {
      closed = true;
      await log.settled();
      await releaseLock(lockPath, mine);
    },
  };
}
