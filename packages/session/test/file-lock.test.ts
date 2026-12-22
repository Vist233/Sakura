// The lock between processes (file-lock.ts), used by a session file and by the consolidation of the memory. Every step is a
// compare-and-swap; nothing is removed after a separate look. Real files, real processes.
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openFileLog, releaseLock, takeLock } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "file-lock-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const never = () => false;

describe("the lock between processes", () => {
  it("appears with its whole body in one step, and is refused to a second taker while held", async () => {
    const lock = join(dir, "x.lock");
    expect(await takeLock(lock, "a 1\n", never)).toEqual({ taken: true });
    expect(await readFile(lock, "utf8")).toBe("a 1\n");
    expect(await takeLock(lock, "b 2\n", never)).toEqual({ taken: false, holder: "a 1\n" });
    await releaseLock(lock, "a 1\n");
    expect(await readdir(dir)).toEqual([]);
  });

  it("releases only its own lock: a holder that lost it leaves the next holder's lock", async () => {
    const lock = join(dir, "x.lock");
    await writeFile(lock, "the next holder\n");
    await releaseLock(lock, "a 1\n");
    expect(await readFile(lock, "utf8")).toBe("the next holder\n");
  });

  it("never removes what is at the lock's path after a take failed and nothing could be read there (a look alone is not a reason)", async () => {
    // a lock path that exists but reads as nothing (a link to nowhere) stands for a lock released between the failed take and the look
    const lock = join(dir, "x.lock");
    await symlink(join(dir, "nowhere"), lock);
    expect((await takeLock(lock, "a 1\n", () => true)).taken).toBe(false);
    expect(await readdir(dir)).toEqual(["x.lock"]);
  });

  it("a breaker that stalled after judging a lock stale does not remove the fresh lock another process took meanwhile", async () => {
    const lock = join(dir, "x.lock");
    await writeFile(lock, "dead 1\n");
    let stalled = false;
    const result = await takeLock(lock, "b 2\n", async ({ body }) => {
      if (body === "dead 1\n" && !stalled) {
        stalled = true; // while this one stalls: another process breaks the dead lock and takes its own
        await rm(lock);
        await writeFile(lock, "a 1\n");
        return true;
      }
      return body.startsWith("dead");
    });
    expect(result).toEqual({ taken: false, holder: "a 1\n" });
    expect(await readFile(lock, "utf8")).toBe("a 1\n");
    expect(await readdir(dir)).toEqual(["x.lock"]);
  });

  it("an empty lock (a run died between creating it and writing it) is broken, but a newer empty lock taken meanwhile is not removed for it", async () => {
    const lock = join(dir, "x.lock");
    await writeFile(lock, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    let stalled = false;
    const result = await takeLock(lock, "b 2\n", async ({ body, mtimeMs }) => {
      const stale = Date.now() - mtimeMs > 30_000;
      if (stale && !stalled) {
        stalled = true; // while this one stalls: another breaks the dead empty lock and creates its own, still empty for a moment
        await rm(lock);
        await writeFile(lock, "");
      }
      return stale || body.startsWith("dead");
    });
    expect(result).toEqual({ taken: false, holder: "" });
    expect(await readdir(dir)).toEqual(["x.lock"]);
  });

  it("breaks a stale lock once, and a claim left by a breaker that died too", async () => {
    const lock = join(dir, "x.lock");
    await writeFile(lock, "dead 1\n");
    const { claimPath } = await import("../src/file-lock.ts");
    await writeFile(claimPath(lock, "dead 1\n"), "dead 2\n");
    const stale = ({ body }: { body: string }) => body.startsWith("dead");
    expect(await takeLock(lock, "a 1\n", stale)).toEqual({ taken: true });
    expect(await readdir(dir)).toEqual(["x.lock"]);
  });
});

it("a session's lock that is still empty is being written by its holder (a disk without hard links): it is refused while young, and broken when it stays empty", async () => {
  const file = join(dir, "s.jsonl");
  await writeFile(`${file}.lock`, "");
  await expect(openFileLog(file)).rejects.toThrow("already open in another process");
  const old = new Date(Date.now() - 60_000);
  await utimes(`${file}.lock`, old, old);
  await (await openFileLog(file)).close();
});

const LONG = process.env.SAKURA_SOAK === "1";
const PROCESSES = LONG ? 100 : 10;
const SECONDS = LONG ? 60 : 3;
const worker = fileURLToPath(new URL("./support/session-lock-worker.ts", import.meta.url));

it(`a session is open in one process at a time: ${PROCESSES} processes for ${SECONDS} s, with processes that die holding it`, { timeout: (SECONDS + 120) * 1000 }, async () => {
  const until = Date.now() + SECONDS * 1000;
  const outputs = await Promise.all(
    Array.from(
      { length: PROCESSES },
      (_, id) =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
          const child = spawn(process.execPath, [worker, dir, String(id), String(until)], { stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk) => (out += chunk));
          child.stderr.on("data", (chunk) => (err += chunk));
          child.on("close", (code) => resolve({ code, out, err }));
        }),
    ),
  );
  const violations = outputs.flatMap(({ out }) => out.split("\n").filter((line) => line.startsWith("VIOLATION")));
  const totals = { opens: 0, refused: 0, deadLocks: 0, deadClaims: 0 };
  for (const { out } of outputs) {
    const last = out.trim().split("\n").at(-1);
    if (!last?.startsWith("{")) continue;
    const one = JSON.parse(last) as typeof totals;
    for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += one[key];
  }
  if (process.env.PERF_REPORT || LONG) console.log(`session lock stress: ${PROCESSES} processes, ${SECONDS} s: ${JSON.stringify(totals)}`);
  expect(
    outputs.filter(({ code }) => code !== 0).map(({ err }) => err.slice(0, 500)),
    "every process ran to its end",
  ).toEqual([]);
  expect(violations.slice(0, 10), `${violations.length} violations`).toEqual([]);
  expect(totals.opens).toBeGreaterThan(PROCESSES);
  expect(totals.deadLocks).toBeGreaterThan(0);
  expect(totals.deadClaims).toBeGreaterThan(0);
  // the file is whole: every line parses, and the session opens again afterwards
  for (const line of (await readFile(join(dir, "session.jsonl"), "utf8")).trim().split("\n")) JSON.parse(line);
  await (await openFileLog(join(dir, "session.jsonl"))).close();
});
