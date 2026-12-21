import { createHash, randomBytes } from "node:crypto";
import { link, open, readFile, rm, stat, writeFile } from "node:fs/promises";

/*
 * A lock file between processes, taken, broken and released only by compare-and-swap steps on the file system. Many processes may reach it
 * at once (two terminals on one session, an editor and a terminal, many sessions consolidating one memory). Acting on a separate look
 * (look: it is stale; then remove it by its path) let two of them hold it at once: the path may name a newer lock by then
 * (formal/MemoryLock-race*). Here:
 *  - taking: the lock appears with its whole body in one step (a temp file linked to the lock's path; the link fails if the lock exists);
 *  - breaking a stale lock: only the one that creates `<lock>.break-<hash of the body seen>` may remove it, and only while it is still the
 *    same file (body and time written); a claim left by a process that died is judged and broken the same way, so nothing is stuck for good;
 *  - a lock that is gone after a failed take is never removed: the take is simply tried again;
 *  - releasing: only a lock that still has this holder's body.
 * The body must tell holders apart (a pid, a time and a token): two locks with the same body are the same holder.
 */

export interface LockBody {
  body: string;
  /** When the lock file was last written: for a body that does not say when it was taken (written by an older version). */
  mtimeMs: number;
  /** Inode and device of the lock file, so a newer lock created in the same mtime tick is never mistaken for the seen one. */
  ino?: number;
  dev?: number;
}
export type IsStale = (lock: LockBody) => boolean | Promise<boolean>;

export async function takeLock(path: string, mine: string, isStale: IsStale): Promise<{ taken: true } | { taken: false; holder: string }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await createWith(path, mine)) return { taken: true };
    const held = await readLock(path);
    if (held === undefined) continue; // released after the take failed: take again; what is there is never removed on a look alone
    if (!(await isStale(held))) return { taken: false, holder: held.body };
    await breakStale(path, held, mine, isStale);
  }
  return { taken: false, holder: (await readLock(path))?.body ?? "" };
}

/** Removes the lock only while it is still this holder's: one that lost it (slower than the lock's time) leaves the next holder's alone. */
export async function releaseLock(path: string, mine: string): Promise<void> {
  if ((await readLock(path))?.body === mine) await rm(path, { force: true });
}

export async function readLock(path: string): Promise<LockBody | undefined> {
  try {
    const [info, body] = await Promise.all([stat(path), readFile(path, "utf8")]);
    return { body, mtimeMs: info.mtimeMs, ino: info.ino, dev: info.dev };
  } catch {
    return undefined;
  }
}

/** The claim on breaking one stale lock: named by what was seen, so all who saw the same lock compete for the same claim. */
export const claimPath = (path: string, seen: string): string => `${path}.break-${createHash("sha256").update(seen).digest("hex").slice(0, 16)}`;

async function breakStale(path: string, seen: LockBody, mine: string, isStale: IsStale): Promise<void> {
  const claim = claimPath(path, seen.body);
  if (!(await createWith(claim, mine))) {
    const other = await readLock(claim);
    if (other && (await isStale(other))) await breakStale(claim, other, mine, isStale); // its claimer died: break the claim
    return; // another one is breaking it, or the dead claim is gone now: the caller takes again
  }
  try {
    if (sameLock(await readLock(path), seen)) await rm(path, { force: true });
  } finally {
    await rm(claim, { force: true }); // safe: the lock that was seen is gone, and no other lock is the same file
  }
}

/** The same lock file: the same body and the same time it was written (a newer lock written meanwhile is newer, also an empty one). */
const sameLock = (now: LockBody | undefined, seen: LockBody): boolean => now !== undefined && now.body === seen.body && now.mtimeMs === seen.mtimeMs && now.ino === seen.ino && now.dev === seen.dev;

/** Creates the file with its body, only if it does not exist. */
async function createWith(path: string, body: string): Promise<boolean> {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, body, { flag: "wx" });
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") throw error;
    return createExclusive(path, body); // a file system without hard links: create, then write (empty for a moment)
  } finally {
    await rm(temp, { force: true });
  }
}

async function createExclusive(path: string, body: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    await handle.writeFile(body, "utf8");
  } finally {
    await handle.close();
  }
  return true;
}
