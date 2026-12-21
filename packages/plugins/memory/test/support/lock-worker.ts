// One process of the lock stress test (lock-stress.test.ts): until the deadline, it runs consolidations through the real lock and the real
// consolidator (atomic write), reads MEMORY.md, and now and then plays a run that died (a lock or a claim left behind with an old time).
// Every break of a rule is written to stdout as a line starting with "VIOLATION"; the totals go to the last line as JSON.
import { createHash } from "node:crypto";
import { open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemoryConsolidator } from "../../src/consolidator.ts";
import { memoryPlugin } from "../../src/index.ts";

const [dir, idText, untilText] = process.argv.slice(2) as [string, string, string];
const id = Number(idText);
const until = Number(untilText);
const lock = join(dir, ".consolidate.lock");
const holder = join(dir, "holder"); // created exclusively by whoever is inside: a second one inside fails to create it
const LOCK_TIMEOUT_MS = 30_000; // far above any honest run here, so a takeover only happens to the dead runs below
const totals = { runs: 0, locked: 0, reads: 0, deadLocks: 0, deadClaims: 0, violations: 0 };
const violation = (text: string) => {
  totals.violations++;
  console.log(`VIOLATION ${id}: ${text}`);
};

// a model that answers with a MEMORY.md naming this process, long enough that a partial file would show
const body = (n: number) => `# memory by ${id}/${n}\n${"- a durable fact\n".repeat(200)}END ${id}/${n}\n`;
let turn = 0;
const consolidator = createMemoryConsolidator({
  readSources: () => ["user: a fact"],
  client: {
    async *stream() {
      const text = body(++turn);
      for (let i = 0; i < text.length; i += 512) yield { type: "text_delta", delta: text.slice(i, i + 512) };
      yield { type: "done", stop: "stop" };
    },
  } as never,
});

const plugin = memoryPlugin({
  dir,
  consolidation: {
    lockTimeoutMs: LOCK_TIMEOUT_MS,
    run: async (context) => {
      let inside: Awaited<ReturnType<typeof open>> | undefined;
      try {
        inside = await open(holder, "wx");
      } catch {
        violation("two runs held the lock at once");
      }
      try {
        await consolidator(context);
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
      } finally {
        if (inside) {
          await inside.close();
          await rm(holder, { force: true });
        }
      }
    },
  },
});

async function readMemory(): Promise<void> {
  const text = await readFile(join(dir, "MEMORY.md"), "utf8").catch(() => undefined);
  if (text === undefined) return;
  totals.reads++;
  const head = /^# memory by (\d+\/\d+)\n/.exec(text)?.[1];
  if (!head || !text.endsWith(`END ${head}\n`)) violation(`MEMORY.md read half written (${text.length} characters)`);
}

/** A run that died holding the lock: its lock stays, with a time long past. Only written when there is no lock (a crash cannot replace a live lock). */
async function dieHoldingTheLock(always = false): Promise<boolean> {
  try {
    const handle = await open(lock, "wx");
    const seen = `${Date.now() - 10 * LOCK_TIMEOUT_MS} dead-${id}-${Math.random()}\n`;
    await handle.writeFile(seen);
    await handle.close();
    totals.deadLocks++;
    if (always || Math.random() < 0.5) await dieBreaking(seen); // and another run died while breaking it
    return true;
  } catch {
    return false;
  }
}

/** A run that died while breaking a stale lock: its claim on that lock stays, also with a time long past. */
async function dieBreaking(seen: string): Promise<void> {
  const claim = `${lock}.break-${createHash("sha256").update(seen).digest("hex").slice(0, 16)}`;
  try {
    const handle = await open(claim, "wx");
    await handle.writeFile(`${Date.now() - 10 * LOCK_TIMEOUT_MS} dead-claim-${id}\n`);
    await handle.close();
    totals.deadClaims++;
  } catch {}
}

if (id === 0) {
  // Guarantee at least one dead claim is planted even if another worker races to claim the dead lock before dieBreaking() opens the claim file.
  while (totals.deadClaims === 0 && Date.now() < until) {
    await dieHoldingTheLock(true);
    if (totals.deadClaims === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
while (Date.now() < until) {
  const roll = Math.random();
  if (roll < 0.02) await dieHoldingTheLock();
  else if (roll < 0.3) await readMemory();
  else {
    const result = await plugin.consolidate({ force: true });
    if (result.ran) totals.runs++;
    else totals.locked++;
  }
}
await writeFile(join(dir, `done-${id}`), "");
console.log(JSON.stringify(totals));
