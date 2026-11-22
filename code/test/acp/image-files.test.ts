// Tool image previews as files next to the session: written once by hash, read back for a replay, the old in-log form still read.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadImageFiles, saveImageFile } from "../../src/acp/attachments.ts";
import { IMAGE_FILE_ENTRY, IMAGE_SNAPSHOT_ENTRY, MAX_TOOL_IMAGE_BYTES } from "../../src/acp/image-snapshot.ts";
import { imageFilesOf, replayUpdates } from "../../src/acp/replay.ts";
import type { LogEntry } from "../../src/framework.ts";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGN4uXjTfwAH9QM+2MSGHgAAAABJRU5ErkJggg==";
let n = 0;
const message = (body: object): LogEntry => ({ id: `e${++n}`, parentId: null, ts: 0, type: "message", message: { ts: 0, ...body } }) as LogEntry;
const custom = (customType: string, data: unknown): LogEntry => ({ id: `e${++n}`, parentId: null, ts: 0, type: "custom", customType, data }) as LogEntry;
// as in a real log: the preview entry is written while the tool runs, before its result
const readCall = (preview: LogEntry) => [
  message({ role: "assistant", content: [{ type: "tool_call", id: "r1", name: "read", args: { path: "shot.png" } }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
  preview,
  message({ role: "tool", toolCallId: "r1", toolName: "read", content: [{ type: "image", mediaType: "image/png", ref: "/w/shot.png" }], isError: false }),
];
const card = (updates: unknown[]) => JSON.stringify(updates.find((update) => (update as { sessionUpdate: string }).sessionUpdate === "tool_call_update"));

describe("tool image previews as files", () => {
  let directory: string;
  beforeEach(async () => (directory = await mkdtemp(join(tmpdir(), "image-files-"))));
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it("the same picture twice is one file, named by its hash", async () => {
    const bytes = Buffer.from(PIXEL, "base64");
    const first = await saveImageFile(directory, bytes, "image/png");
    const second = await saveImageFile(directory, bytes, "image/png");
    assert.equal(first, second);
    assert.match(first!, /[0-9a-f]{16}\.png$/);
    assert.deepEqual(await readdir(directory), [first!.slice(directory.length + 1)]);
    assert.equal(await saveImageFile(directory, bytes, "image/tiff"), undefined);
  });

  it("reads only its own files: a foreign name, a relative path, a missing or oversized file is left out", async () => {
    const own = (await saveImageFile(directory, Buffer.from(PIXEL, "base64"), "image/png"))!;
    const foreign = join(directory, "notes.png");
    await writeFile(foreign, Buffer.from(PIXEL, "base64"));
    const large = join(directory, `${"a".repeat(16)}.png`);
    await writeFile(large, Buffer.alloc(MAX_TOOL_IMAGE_BYTES + 1));
    const loaded = await loadImageFiles([
      { mimeType: "image/png", path: own },
      { mimeType: "image/png", path: foreign },
      { mimeType: "image/png", path: "relative/0123456789abcdef.png" },
      { mimeType: "image/png", path: join(directory, "fedcba9876543210.png") },
      { mimeType: "image/png", path: large },
    ]);
    assert.deepEqual([...loaded.keys()], [own]);
    assert.deepEqual(loaded.get(own), { type: "image", mimeType: "image/png", data: PIXEL });
  });

  it("a replay shows the files that could be read and counts the others as omitted", async () => {
    const log = readCall(
      custom(IMAGE_FILE_ENTRY, {
        callId: "r1",
        images: [
          { mimeType: "image/png", path: "/s/0123456789abcdef.png" },
          { mimeType: "image/png", path: "/s/fedcba9876543210.png" },
        ],
        omittedImages: 1,
      }),
    );
    assert.deepEqual(
      imageFilesOf(log).map((ref) => ref.path),
      ["/s/0123456789abcdef.png", "/s/fedcba9876543210.png"],
    );
    const shown = card(replayUpdates(log, { cwd: "/w", images: new Map([["/s/0123456789abcdef.png", { type: "image", mimeType: "image/png", data: PIXEL }]]) }));
    assert.equal(shown.split(PIXEL).length - 1, 2, "the bytes are shown once in the card and once in the raw output");
    assert.match(shown, /2 image preview\(s\) omitted/);
  });

  it("an entry from 0.5.5 or 0.5.6 with the bytes in the log still replays", () => {
    const log = readCall(custom(IMAGE_SNAPSHOT_ENTRY, { callId: "r1", images: [{ type: "image", mimeType: "image/png", data: PIXEL }], omittedImages: 0 }));
    assert.deepEqual(imageFilesOf(log), []);
    assert.match(card(replayUpdates(log, { cwd: "/w" })), new RegExp(PIXEL.replace(/[+/=]/g, "\\$&")));
  });
});
