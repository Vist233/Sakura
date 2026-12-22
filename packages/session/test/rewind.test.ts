import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LogEntry, Message } from "@sakura/kernel";
import { createRng } from "@sakura/testing";
import { createMemoryLog, openFileLog } from "../src/index.ts";
import { text, textOf } from "./helpers.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rewind-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const range = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => index + 1 + offset);
const say = (value: string): { type: "message"; message: Message } => ({ type: "message", message: { role: "user", content: text(value), ts: 1 } });

describe("rewinding a memory log", () => {
  it("appends after a rewind branch off the chosen entry", async () => {
    const log = createMemoryLog();
    const a = await log.append(say("a"));
    const b = await log.append(say("b"));
    await log.append(say("c"));
    log.rewindTo(a.id);
    const d = await log.append(say("d"));
    expect(d.parentId).toBe(a.id);
    expect((await log.project()).map(textOf)).toEqual(["a", "d"]);
    expect(b.id).not.toBe(d.id);
  });

  it("the old branch is kept and can be returned to", async () => {
    const log = createMemoryLog();
    await log.append(say("a"));
    const b = await log.append(say("b"));
    const c = await log.append(say("c"));
    log.rewindTo(b.id);
    await log.append(say("x"));
    expect((await log.project()).map(textOf)).toEqual(["a", "b", "x"]);
    log.rewindTo(c.id);
    expect((await log.project()).map(textOf)).toEqual(["a", "b", "c"]);
  });

  it("rewinding to the leaf changes nothing", async () => {
    const log = createMemoryLog();
    await log.append(say("a"));
    const b = await log.append(say("b"));
    log.rewindTo(b.id);
    expect((await log.branch()).map((entry) => entry.id)).toContain(b.id);
    expect((await log.project()).map(textOf)).toEqual(["a", "b"]);
  });

  it("rejects an id that is not in the log", async () => {
    const log = createMemoryLog();
    await log.append(say("a"));
    expect(() => log.rewindTo("nope")).toThrow("no entry");
  });

  it("can rewind to the very beginning (before the first entry)", async () => {
    const log = createMemoryLog();
    await log.append(say("a"));
    log.rewindTo(null);
    const root = await log.append(say("fresh"));
    expect(root.parentId).toBeNull();
    expect((await log.project()).map(textOf)).toEqual(["fresh"]);
  });

  it("reports the current leaf", async () => {
    const log = createMemoryLog();
    expect(log.leaf()).toBeNull();
    const a = await log.append(say("a"));
    expect(log.leaf()).toBe(a.id);
    log.rewindTo(null);
    expect(log.leaf()).toBeNull();
  });

  for (const seed of range(40)) {
    it(`matches a tree model under random appends and rewinds (seed ${seed})`, async () => {
      const rng = createRng(seed);
      let counter = 0;
      const log = createMemoryLog({ newId: () => `n${++counter}` });
      const parent = new Map<string, string | null>();
      let leaf: string | null = null;
      const ids: string[] = [];
      for (let step = 0; step < rng.int(5, 40); step++) {
        if (ids.length > 0 && rng.chance(0.3)) {
          leaf = rng.chance(0.15) ? null : rng.pick(ids);
          log.rewindTo(leaf);
        } else {
          const entry = await log.append(say(`m${step}`));
          parent.set(entry.id, leaf);
          expect(entry.parentId).toBe(leaf);
          leaf = entry.id;
          ids.push(entry.id);
        }
        const expected: string[] = [];
        for (let at = leaf; at !== null; at = parent.get(at) ?? null) expected.unshift(at);
        expect((await log.branch()).map((entry) => entry.id)).toEqual(expected);
      }
    });
  }
});

describe("rewinding a file log", () => {
  it("keeps every branch in the file and restores the last one on reopening", async () => {
    const path = join(dir, "s.jsonl");
    const log = await openFileLog(path);
    await log.append(say("a"));
    const b = await log.append(say("b"));
    await log.append(say("c"));
    log.rewindTo(b.id);
    await log.append(say("x"));
    await log.close();
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1 + 4 + 1); // the header, four entries, and the line that records the rewind
    expect(JSON.parse(lines[4]!)).toEqual({ type: "rewind", to: b.id });
    const reopened = await openFileLog(path);
    expect((await reopened.project()).map(textOf)).toEqual(["a", "b", "x"]);
    await reopened.close();
  });

  it("appends after reopening continue from the last entry written", async () => {
    const path = join(dir, "s2.jsonl");
    const log = await openFileLog(path);
    const a = await log.append(say("a"));
    log.rewindTo(null);
    const z = await log.append(say("z"));
    await log.close();
    const reopened = await openFileLog(path);
    const next = await reopened.append(say("n"));
    expect(next.parentId).toBe(z.id);
    expect(a.id).not.toBe(z.id);
    await reopened.close();
  });
});

describe("going back while entries are being saved", () => {
  const data = (entries: readonly LogEntry[]) => entries.map((entry) => (entry as { data?: unknown }).data);
  const custom = (value: string) => ({ type: "custom", customType: "note", data: value }) as const;
  // the entries asked for before are of the conversation that was left, whether they are being saved or wait for it; the ones after belong to the new one
  for (const waiting of [1, 2, 3]) {
    for (const follow of [false, true]) {
      it(`what was undone stays undone, here and after opening it again (${waiting} under way, ${follow ? "one" : "nothing"} after)`, async () => {
        const path = join(dir, "s.jsonl");
        const log = await openFileLog(path);
        const kept = await log.append(custom("kept"));
        await log.append(custom("undone"));
        const under = Array.from({ length: waiting }, (_, i) => log.append(custom(`late ${i}`)));
        await Promise.resolve(); // the first of them has started
        log.rewindTo(kept.id);
        const next = follow ? log.append(custom("next")) : undefined;
        await Promise.all([...under, next]);
        const expected = follow ? ["kept", "next"] : ["kept"];
        expect(data(await log.branch())).toEqual(expected);
        await log.close();
        const reopened = await openFileLog(path);
        expect(data(await reopened.branch())).toEqual(expected);
        await reopened.close();
      });
    }
  }
});
