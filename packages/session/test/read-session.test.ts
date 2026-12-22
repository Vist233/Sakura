import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openFileLog, readSession } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "read-session-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));
const note = (data: string) => ({ type: "custom", customType: "note", data }) as const;

it("reads a session another holder has open: all entries, and the branch without what was undone, also when nothing followed the undo", async () => {
  const file = join(dir, "s.jsonl");
  const log = await openFileLog(file);
  const kept = await log.append(note("kept"));
  await log.append(note("undone"));
  log.rewindTo(kept.id);
  await log.append(note("instead"));
  const data = (entries: readonly unknown[]) => entries.map((entry) => (entry as { data: string }).data);
  let read = await readSession(file);
  expect(data(read.entries)).toEqual(["kept", "undone", "instead"]);
  expect(data(read.branch)).toEqual(["kept", "instead"]);
  log.rewindTo(kept.id);
  await log.close();
  read = await readSession(file);
  expect(data(read.branch)).toEqual(["kept"]);
});

it("a closed session is not written any more; what was asked for before the close is", async () => {
  const file = join(dir, "s.jsonl");
  const log = await openFileLog(file);
  const before = log.append(note("before"));
  const closing = log.close();
  await expect(log.append(note("after"))).rejects.toThrow(/closed/);
  await Promise.all([before, closing]);
  const text = await readFile(file, "utf8");
  expect(text).toContain("before");
  expect(text).not.toContain("after");
});

it("going back is refused after the close: the file may be another process's by then", async () => {
  const file = join(dir, "s.jsonl");
  const log = await openFileLog(file);
  const first = await log.append(note("first"));
  await log.append(note("second"));
  await log.close();
  const before = await readFile(file, "utf8");
  expect(() => log.rewindTo(first.id)).toThrow(/closed/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await readFile(file, "utf8")).toBe(before);
});
