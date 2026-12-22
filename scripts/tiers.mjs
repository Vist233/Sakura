#!/usr/bin/env node
// The three tiers of testing, so that nobody has to remember a list:
//   dev      while working (about 1 to 2 minutes): types, lint, and the packages that change most (env, tools), with short fuzz rounds
//   commit   before a commit or a push (the pre-push hook runs it; CI runs the same): the whole offline check and the CLI tests
//   release  before a release: commit, then the proofs (mutations, red on base, formal models, soak), long fuzz with several seeds, the real tests that this
//            machine can run (docker, ssh), the build; the real-model drive and the Colab run are named at the end (or run with --colab)
//   node scripts/tiers.mjs dev|commit|release [--base REF] [--keep-going] [--colab]
// Every step runs in a clean home with the browser headless, so that nothing of the person's setup changes the result. Slow steps that depend on the load of the
// machine (the long fuzz, the soak) are for the release tier and for Colab, not for the machine somebody is working on.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { base: { type: "string" }, "keep-going": { type: "boolean" }, colab: { type: "boolean" } } });
const tier = positionals[0];
if (!["dev", "commit", "release"].includes(tier ?? "")) {
  console.error("usage: node scripts/tiers.mjs dev|commit|release [--base REF] [--keep-going] [--colab]");
  process.exit(2);
}
const home = mkdtempSync(join(tmpdir(), "tier-home-"));
const clean = { ...process.env, HOME: home, BROWSER_USE_HEADLESS: "1" };
const has = (program) => spawnSync(program, ["--version"], { stdio: "ignore" }).status === 0;
const dockerImage = () => {
  try {
    execFileSync("docker", ["image", "inspect", "node:22-slim"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** A step: a name, a command, extra environment, and a reason to skip (a skipped step is said, never silent). */
const step = (name, command, extra = {}, skip) => ({ name, command, extra, skip });

const dev = [
  step("types (framework)", "npx tsc --noEmit -p tsconfig.json"),
  step("types (sakuracode)", "npm --prefix code run typecheck"),
  step("lint and format", "npm run lint && npm run format:check"),
  step("env and tools packages, short fuzz", "npx vitest run packages/env packages/plugins/tools", { FUZZ_ROUNDS: "2", FUZZ_STEPS: "8" }),
];
const commit = [
  step("mutations still fit the source", "node scripts/mutate.mjs --check"),
  step("the offline check (boundaries, skills, types, lint, format, 7,000+ tests)", "npm run check"),
  step("types (sakuracode)", "npm --prefix code run typecheck"),
  step("sakuracode tests", "npm --prefix code test"),
];
const base = values.base ?? "origin/main";
const release = [
  ...commit,
  step("mutations (each rule put back must make a test fail)", "node scripts/mutate.mjs"),
  step(`red on base (${base})`, `sh scripts/red-on-base.sh ${base}`),
  step("formal models (TLA+)", "sh formal/check.sh", {}, has("java") ? undefined : "java is not here"),
  step("speed and memory (the packages)", "npm run test:perf"),
  step("speed and memory (the program, the scripted model)", "npm --prefix code run test:perf"),
  step("soak (500 conversations)", "npx vitest run packages/agent/test/soak-tool-calls.test.ts", { SAKURA_SOAK: "1" }),
  ...[11, 12, 13].map((seed) =>
    step(`long fuzz and differential, seed ${seed}`, "npx vitest run packages/env/test/shell/fuzz.test.ts packages/env/test/shell/differential.test.ts", {
      FUZZ_SEED: String(seed),
      FUZZ_ROUNDS: "30",
    }),
  ),
  step(
    "real docker (a container from node:22-slim)",
    "npx vitest run packages/env/test/docker-real.test.ts",
    {},
    has("docker") && dockerImage() ? undefined : "docker, or the image node:22-slim, is not here",
  ),
  step("build and run the packaged CLI", "npm run build && node dist/sdk/cli.js --help"),
];
const steps = tier === "dev" ? dev : tier === "commit" ? commit : release;

const results = [];
for (const item of steps) {
  if (item.skip) {
    results.push({ name: item.name, status: "SKIP", note: item.skip, seconds: 0 });
    console.log(`SKIP  ${item.name} (${item.skip})`);
    continue;
  }
  console.log(`\n== ${item.name}\n   ${item.command}`);
  const started = Date.now();
  const outcome = spawnSync(item.command, { shell: true, stdio: "inherit", env: { ...clean, ...item.extra } });
  const seconds = Math.round((Date.now() - started) / 1000);
  results.push({ name: item.name, status: outcome.status === 0 ? "PASS" : "FAIL", note: "", seconds });
  if (outcome.status !== 0 && !values["keep-going"]) break;
}

console.log(`\n${"=".repeat(70)}\ntier: ${tier}`);
for (const result of results) console.log(`${result.status.padEnd(5)} ${String(result.seconds).padStart(4)} s  ${result.name}${result.note ? ` (${result.note})` : ""}`);
const failed = results.some((result) => result.status === "FAIL");
if (!failed && tier === "release") {
  console.log("\nStill by hand for a release (they need a model key or a second machine):");
  console.log(
    "  bash scripts/release/e2e.sh           the real CLI with a real model (DeepSeek by default): mech s1-s16 (state, limits, signals, background tasks, --docker, --sandbox, memory, the screen) and tasks t1-t8",
  );
  console.log("  node scripts/release/colab.mjs        the heavy and timing tests, and the CLI over a real sshd, on a Colab machine");
  if (values.colab) {
    console.log("\n== Colab\n");
    const colab = spawnSync("node", ["scripts/release/colab.mjs"], { stdio: "inherit", env: clean });
    if (colab.status !== 0) process.exitCode = 1;
  }
}
if (failed) process.exitCode = 1;
else if (steps.length > results.length) process.exitCode = 1;
