// Random sequences of commands with random limits, moves to the background and stops. Every command prints lines that are known beforehand, so after each one the
// output is checked exactly (or as a prefix when it was stopped), a moved command must end with all of its lines, and the state the later commands see must be
// the one the last command that ended normally left. Kind of test: simulated world (real bash). Seeded: FUZZ_SEED, FUZZ_ROUNDS, FUZZ_STEPS.
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listJobs, stopJob } from "../../src/shell/index.ts";
import { MACHINES, makeShell } from "./support.ts";

const SEED = Number(process.env.FUZZ_SEED ?? 1);
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 4);
const STEPS = Number(process.env.FUZZ_STEPS ?? 10);

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const NOTE = /\n?\[(?:Still running after [\d.]+ seconds: interrupted\.|Interrupted\.)\]$/;

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "shell-fuzz-")));
});
afterEach(async () => {
  for (const job of listJobs(join(dir, ".jobs"))) await stopJob(join(dir, ".jobs"), job.id);
  for (let waited = 0; waited < 30 && listJobs(join(dir, ".jobs")).some((job) => job.running); waited++) await sleep(100);
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe.each(MACHINES)("random commands, limits, moves and stops, on the %s machine", (kind) => {
  for (let round = 0; round < ROUNDS; round++) {
    it(`seed ${SEED}, round ${round}`, async () => {
      const next = random(SEED * 7919 + round);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
      const shell = makeShell(kind, { cwd: dir, jobsDir: join(dir, ".jobs"), killGraceMs: 200 });
      const moved: Array<{ lines: string; handle: NonNullable<Awaited<ReturnType<typeof shell.exec>>["background"]> }> = [];
      let expectedState = "none";
      await mkdir(join(dir, "d0"));
      await mkdir(join(dir, "d1"));
      let expectedDir = dir;
      try {
        for (let i = 0; i < STEPS; i++) {
          const kind = next();
          if (kind < 0.2) {
            await shell.exec(`export S=quick${i}`, {});
            expectedState = `quick${i}`;
            continue;
          }
          if (kind < 0.28) {
            const target = pick(["d0", "d1", ".."]);
            const result = await shell.exec(`cd ${target === ".." ? '"$(dirname "$PWD")"' : join(dir, target)}`, {});
            expect(result.exitCode).toBe(0);
            expectedDir = target === ".." ? (expectedDir === dir ? dir : dir) : join(dir, target);
            if (target === ".." && expectedDir === dir) await shell.exec(`cd ${dir}`, {});
            continue;
          }
          if (kind < 0.33) {
            const code = 1 + Math.floor(next() * 5);
            const result = await shell.exec(`exit ${code}`, {});
            expect(result.exitCode).toBe(code);
            continue;
          }
          if (kind < 0.38) {
            const result = await shell.exec("seq 1 20000", {});
            expect(result.output).toBe(Array.from({ length: 20000 }, (_, n) => `${n + 1}\n`).join(""));
            continue;
          }
          if (kind < 0.43) {
            // what a command starts with & goes on after it: the call is not held, and the next command is not in its way
            const result = await shell.exec("(sleep 0.3; echo late) & echo now", {});
            expect(result.output).toBe("now\n");
            continue;
          }
          const count = 1 + Math.floor(next() * 5);
          const gap = pick([0, 0.05, 0.1]);
          const full = Array.from({ length: count }, (_, n) => `L${i}-${n + 1}\n`).join("");
          const body = `for n in $(seq 1 ${count}); do echo L${i}-$n; sleep ${gap}; done`;
          const duration = count * gap * 1000;
          const limit = pick([undefined, 80, 250, 600]);
          const mode = pick(["interrupt", "background"] as const);
          const controller = new AbortController();
          const abortAt = next() < 0.2 ? Math.floor(next() * 400) : undefined;
          if (abortAt !== undefined) setTimeout(() => controller.abort(), abortAt);
          // a command that moves would change the state at its end if it were still the shell's: it must not
          const finalName = mode === "background" && limit !== undefined ? `moved${i}` : `done${i}`;
          const command = mode === "background" && limit !== undefined ? `${body}; sleep 0.25; export S=${finalName}` : `${body}; export S=${finalName}`;
          const result = await shell.exec(command, { ...(limit !== undefined ? { timeoutMs: limit } : {}), onTimeout: mode, signal: controller.signal });
          if (result.background) {
            expect(result.exitCode).toBeNull();
            expect(full.startsWith(result.output), `moved: ${JSON.stringify(result.output)} is not the start of ${JSON.stringify(full)}`).toBe(true);
            moved.push({ lines: full, handle: result.background });
          } else if (result.timedOut || abortAt !== undefined || (limit !== undefined && duration + 100 > limit && result.exitCode !== 0)) {
            const text = result.output.replace(NOTE, "");
            expect(full.startsWith(text), `stopped: ${JSON.stringify(text)} is not the start of ${JSON.stringify(full)}`).toBe(true);
            // the stop may have come before the `export` at the end of the command: the state is then the one before it, or done
            const seen = (await shell.exec('echo "$S"', {})).output.trim();
            expect([expectedState === "none" ? "" : expectedState, finalName]).toContain(seen);
            expectedState = seen === "" ? "none" : seen;
          } else {
            expect(result.output).toBe(full);
            expect(result.exitCode).toBe(0);
            expectedState = finalName;
          }
        }
        for (const { lines, handle } of moved) {
          const final = await handle.wait();
          expect(final.output.replace(NOTE, "")).toBe(lines);
        }
        const last = await shell.exec('echo "$S"; pwd', {});
        expect(last.output).toBe(`${expectedState === "none" ? "" : expectedState}\n${expectedDir}\n`);
      } finally {
        await shell.dispose();
      }
    }, 120_000);
  }
});
