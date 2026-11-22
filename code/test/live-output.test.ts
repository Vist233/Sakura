import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

it("refuses live evidence inside the workspace, including through an external symlink, before reading credentials", async () => {
  const script = new URL("./live/acp-regressions.ts", import.meta.url).pathname;
  const inside = new URL("../", import.meta.url).pathname;
  const temporary = await mkdtemp(join(tmpdir(), "live-evidence-boundary-"));
  try {
    const link = join(temporary, "inside");
    await symlink(inside, link, "junction");
    for (const output of [inside, link]) {
      const result = spawnSync(process.execPath, [script, output], { env: { PATH: process.env.PATH }, encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Live evidence must stay outside the independent workspace/);
      assert.doesNotMatch(result.stderr, /Configured CommandCode credentials/);
    }
  } finally {
    await rm(temporary, { recursive: true });
  }
});
