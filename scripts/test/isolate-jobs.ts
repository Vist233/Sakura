// Preloaded by vitest: the files of the commands that the tests run go to a temporary directory, not to the one the person's own sessions use.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SAKURA_JOBS_DIR ??= mkdtempSync(join(tmpdir(), "sakura-test-jobs-"));
