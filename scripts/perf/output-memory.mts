// Diagnostic: how much the process grows while a command prints a lot (the shell reads the output in pieces and keeps the end).
//   node --expose-gc --experimental-strip-types scripts/perf/output-memory.mts [MB ...]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShell } from "../../packages/env/src/shell/index.ts";

const sizes = process.argv.slice(2).map(Number).filter(Boolean);
for (const mb of sizes.length > 0 ? sizes : [30, 100, 300]) {
  const dir = mkdtempSync(join(tmpdir(), "memx-"));
  const shell = createShell({ cwd: dir, jobsDir: join(dir, "jobs") });
  (globalThis as { gc?: () => void }).gc?.();
  const before = process.memoryUsage().rss / 1_048_576;
  let peak = before;
  const watching = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss / 1_048_576);
  }, 20);
  const started = performance.now();
  const result = await shell.exec(`head -c ${mb * 1_048_576} /dev/zero | tr '\\0' 'x'; echo`, {});
  clearInterval(watching);
  console.log(
    `${mb} MB: ${((performance.now() - started) / 1000).toFixed(1)} s, returned ${(result.output.length / 1048576).toFixed(1)} M characters, peak RSS growth ${(peak - before).toFixed(0)} MB`,
  );
  await shell.dispose();
}
