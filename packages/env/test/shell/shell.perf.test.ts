// Speed and memory of the shell. Budgets are about ten times what a quiet machine measured (a short command 11 ms), so that only a change that makes something an
// order of magnitude worse fails. Real bash, real processes. `npm run test:perf`.
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createShell, listJobs } from "../../src/shell/index.ts";
import type { Shell } from "../../src/shell/index.ts";

let dir: string;
let shell: Shell;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shell-perf-"));
  shell = createShell({ cwd: dir, jobsDir: join(dir, "jobs") });
});
afterEach(async () => {
  await shell.dispose();
  await rm(dir, { recursive: true, force: true });
});

const heapMb = (): number => {
  (globalThis as { gc?: () => void }).gc?.();
  return process.memoryUsage().heapUsed / 1_048_576;
};
const rssMb = (): number => process.memoryUsage().rss / 1_048_576;
const percentile = (values: number[], p: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] as number;

describe("speed of the shell", () => {
  it("a short command costs well under a tenth of a second (the median), and the slow ones are not far behind", async () => {
    await shell.exec("true", {}); // the first one prepares the directory
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      const started = performance.now();
      const result = await shell.exec(`echo ${i}`, {});
      times.push(performance.now() - started);
      expect(result.output).toBe(`${i}\n`);
    }
    expect(percentile(times, 0.5), `median ${percentile(times, 0.5).toFixed(0)} ms`).toBeLessThan(100);
    expect(percentile(times, 0.95), `95th ${percentile(times, 0.95).toFixed(0)} ms`).toBeLessThan(400);
  });

  it("200 commands in a row: the last ones are not slower than the first ones, and the heap does not grow", async () => {
    await shell.exec("export CARRIED=1", {});
    const times: number[] = [];
    const before = heapMb();
    for (let i = 0; i < 200; i++) {
      const started = performance.now();
      await shell.exec("echo $CARRIED", {});
      times.push(performance.now() - started);
    }
    const first = percentile(times.slice(0, 40), 0.5);
    const last = percentile(times.slice(-40), 0.5);
    expect(last, `first ${first.toFixed(0)} ms, last ${last.toFixed(0)} ms`).toBeLessThan(Math.max(first * 3, 50));
    expect(heapMb() - before, "heap growth in MB").toBeLessThan(40);
  });
});

describe("memory of the shell", () => {
  it("a command that prints 30 MB comes back in time, and the process does not grow by the size of the output", async () => {
    const before = rssMb();
    const started = performance.now();
    const result = await shell.exec("head -c 31457280 /dev/zero | tr '\\0' 'x'; echo", {});
    const seconds = (performance.now() - started) / 1000;
    expect(result.output.length).toBeGreaterThan(0);
    expect(seconds, `${seconds.toFixed(1)} s`).toBeLessThan(20);
    expect(rssMb() - before, "RSS growth in MB").toBeLessThan(250);
  });
});

describe("speed of the list of tasks (the status bar asks for it every two seconds)", () => {
  it("400 records of one conversation are read in a fraction of a second", async () => {
    const root = join(dir, "many");
    await mkdir(root);
    for (let i = 0; i < 400; i++) {
      const id = `job${String(i).padStart(4, "0")}`;
      await mkdir(join(root, id));
      await writeFile(
        join(root, id, "meta.json"),
        JSON.stringify({
          id,
          pid: 4_000_000 + i,
          command: "echo",
          cwd: "/",
          startedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          startTime: "t",
          kind: "background",
          output: join(root, id, "out"),
        }),
      );
      await writeFile(join(root, id, "end"), "0");
      await utimes(join(root, id), new Date(), new Date());
    }
    listJobs(root); // the first read warms the file system cache
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      expect(listJobs(root).length).toBe(400);
      times.push(performance.now() - started);
    }
    expect(percentile(times, 0.5), `median ${percentile(times, 0.5).toFixed(0)} ms`).toBeLessThan(150);
  });
});
