import assert from "node:assert/strict";
import { it } from "node:test";
import { imageSnapshots, MAX_TOOL_IMAGE_BYTES, MAX_TOOL_IMAGES } from "../../src/acp/image-snapshot.ts";

it("accepts bounded image snapshots and rejects malformed or oversized replay data", () => {
  const image = { type: "image", mimeType: "image/png", data: "AA==" };
  assert.deepEqual(imageSnapshots([image]), [image]);
  assert.deepEqual(imageSnapshots([]), []);
  for (const value of [null, {}, [null], [{ ...image, mimeType: "text/html" }], [{ ...image, data: "bad" }], [{ ...image, data: "<script>" }], Array(MAX_TOOL_IMAGES + 1).fill(image)])
    assert.equal(imageSnapshots(value), undefined);
  const edge = (size: number) => [{ ...image, data: Buffer.alloc(size).toString("base64") }];
  assert.ok(imageSnapshots(edge(MAX_TOOL_IMAGE_BYTES)));
  assert.equal(imageSnapshots(edge(MAX_TOOL_IMAGE_BYTES + 1)), undefined);
});
