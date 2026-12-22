// Which messages a consolidation reads (unread.ts): every message that was kept, once, whatever happens between and during the reads.
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forkLog, openFileLog } from "@sakura/session";
import type { FileLog } from "@sakura/session";
import { createRng } from "@sakura/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryConsolidator, createUnreadSessions } from "../src/index.ts";

let dir: string;
let open: Map<string, FileLog>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mem-unread-"));
  open = new Map();
});
afterEach(async () => {
  for (const log of open.values()) await log.close();
  await rm(dir, { recursive: true, force: true });
});

const file = (id: string) => join(dir, `${id}.jsonl`);
async function session(id: string, now?: () => number): Promise<FileLog> {
  const log = open.get(id) ?? (await openFileLog(file(id), now ? { now } : {}));
  open.set(id, log);
  return log;
}
const say = (log: FileLog, text: string) => log.append({ type: "message", message: { role: "user", content: [{ type: "text", text }], ts: 1 } });
const unread = (maxChars?: number) => createUnreadSessions({ dir, sessions: async () => [...open.keys()].map((id) => ({ id, file: file(id) })), ...(maxChars ? { maxChars } : {}) });
const words = (sources: string[]) => sources.flatMap((source) => source.split("\n").map((line) => line.replace("user: ", "")));

describe("what a consolidation reads", () => {
  it("gives the same again until it is committed, then only what is new", async () => {
    const a = await session("a");
    await say(a, "one");
    expect(words((await unread().read()).sources)).toEqual(["one"]);
    const second = await unread().read();
    expect(words(second.sources)).toEqual(["one"]);
    await say(a, "said while the consolidation ran");
    await second.commit();
    expect(await unread().count()).toBe(1);
    const third = await unread().read();
    expect(words(third.sources)).toEqual(["said while the consolidation ran"]);
    await third.commit();
    expect(await unread().count()).toBe(0);
  });

  it("gives what does not fit to the next read, and a message larger than a whole read does not block the rest", async () => {
    const a = await session("a");
    await say(a, "x".repeat(500));
    await say(a, "after");
    const first = await unread(100).read();
    expect(first.sources.join("").length).toBeLessThanOrEqual(100);
    await first.commit();
    expect(words((await unread(100).read()).sources)).toEqual(["after"]);
  });

  it("does not read the beginning of a fork again", async () => {
    const a = await session("a");
    await say(a, "shared");
    await forkLog(a, file("b"));
    await say(await session("b"), "only in the fork");
    expect(words((await unread().read()).sources).sort()).toEqual(["only in the fork", "shared"]);
  });

  it("goes on from the time an older version kept", async () => {
    let clock = 1000;
    const a = await session("a", () => clock);
    await say(a, "before");
    await writeFile(join(dir, ".consolidate-state.json"), JSON.stringify({ lastConsolidatedAt: 1500 }));
    clock = 2000;
    await say(a, "since");
    expect(words((await unread().read()).sources)).toEqual(["since"]);
  });

  it("starts a project with its eight newest sessions", async () => {
    for (let i = 0; i < 11; i++) {
      const at = 1_000_000 + i * 10_000;
      await say(await session(`s${i}`, () => at), `m${i}`);
      await utimes(file(`s${i}`), at / 1000, at / 1000);
    }
    expect(words((await unread().read()).sources)).toEqual(["m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10"]);
  });

  it("an unreadable session does not stop the others", async () => {
    await say(await session("a"), "good");
    await session("bad");
    await writeFile(file("bad"), "not json\n");
    expect(words((await unread().read()).sources)).toEqual(["good"]);
  });

  it("a consolidation that fails has read nothing", async () => {
    await say(await session("a"), "one");
    const run = createMemoryConsolidator({
      client: {
        model: { id: "m", contextWindow: 1000, supportsImages: false },
        async *stream() {
          yield { type: "text_delta", delta: "half" };
          yield { type: "done", stop: "length" };
        },
      },
      readSources: unread().read,
    });
    await expect(run({ dir, indexPath: join(dir, "MEMORY.md"), reason: "manual" })).rejects.toThrow(/did not complete/);
    expect(await unread().count()).toBe(1);
  });

  // The clock stands still in half of the runs: the order in the file decides, never the time.
  for (const seed of Array.from({ length: 60 }, (_, i) => i + 1)) {
    it(`every kept message once, none that was undone before it was read (seed ${seed})`, async () => {
      const rng = createRng(seed);
      let clock = 1000;
      const now = () => (seed % 2 ? clock++ : clock);
      const got: string[] = [];
      const undoneUnread = new Set<string>();
      const said: Array<{ text: string; id: string; session: string }> = [];
      let n = 0;
      const consolidate = async () => {
        const reading = await unread(rng.int(60, 200)).read();
        if (rng.int(0, 3) === 0) await write(); // said while the model works
        if (rng.int(0, 4) === 0) return; // it failed: nothing counts as read
        await reading.commit();
        got.push(...words(reading.sources));
      };
      const write = async () => {
        const id = `s${rng.int(0, 3)}`;
        const text = `message-${n++}`;
        said.push({ text, id: (await say(await session(id, now), text)).id, session: id });
      };
      const undo = async () => {
        const id = `s${rng.int(0, 3)}`;
        const log = await session(id, now);
        const spoken = (await log.branch()).filter((entry) => entry.type === "message");
        const target = spoken[rng.int(0, Math.max(0, spoken.length - 1))];
        if (!target) return;
        const gone = new Set((await log.branch()).slice((await log.branch()).indexOf(target)).map((entry) => entry.id));
        for (const one of said) if (gone.has(one.id) && !got.includes(one.text)) undoneUnread.add(one.text);
        log.rewindTo(target.parentId);
        if (rng.int(0, 1)) await log.append({ type: "custom", customType: "x", data: 1 });
        else {
          await log.close(); // the rewind is a line of its own at the end of the file
          open.delete(id);
          await session(id, now);
        }
      };
      await session("s0", now);
      for (let step = 0; step < 40; step++) {
        const what = rng.int(0, 9);
        if (what < 6) await write();
        else if (what < 8) await undo();
        else await consolidate();
      }
      for (let i = 0; i < 100 && (await unread().count()) > 0; i++) {
        const reading = await unread(200).read();
        await reading.commit();
        got.push(...words(reading.sources));
      }
      expect(got.toSorted()).toEqual([...new Set(got)].toSorted());
      expect(got.toSorted()).toEqual(
        said
          .map((one) => one.text)
          .filter((text) => !undoneUnread.has(text))
          .toSorted(),
      );
    });
  }

  it("keeps its positions in a file of its own, whole", async () => {
    await say(await session("a"), "one");
    await (await unread().read()).commit();
    expect(Object.keys(JSON.parse(await readFile(join(dir, ".consolidate-read.json"), "utf8")).sessions)).toEqual(["a"]);
  });
});
