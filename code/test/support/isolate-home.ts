// Preloaded by : points HOME at an empty temp directory so no test reads the developer's real ~/.sakura or ~/.agents.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = mkdtempSync(join(tmpdir(), "sakura-test-home-"));
// and the files of the commands the tests run go there too, not into the directory of the person who runs the tests (it filled up with thousands of records and made the status bar slow)
process.env.SAKURA_JOBS_DIR = join(process.env.HOME, "jobs");
