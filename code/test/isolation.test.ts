import assert from "node:assert/strict";
import { it } from "node:test";

it("the tests never write the commands' files into the directory that the person's own sessions use", () => {
  assert.ok(process.env.SAKURA_JOBS_DIR, "SAKURA_JOBS_DIR is set for the tests");
  assert.ok(process.env.SAKURA_JOBS_DIR.startsWith(process.env.HOME ?? "\0"), "inside the temporary home");
});
