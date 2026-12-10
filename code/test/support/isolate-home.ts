// Preloaded by : points HOME at an empty temp directory so no test reads the developer's real ~/.sakura or ~/.agents.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = mkdtempSync(join(tmpdir(), "sakura-test-home-"));
