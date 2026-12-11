#!/usr/bin/env node
// Automatic mutation testing of one source file: change one operator or value at a time, run the tests that cover the file, and list the changes that no test noticed (the
// survivors). A survivor is a missing test, a test that does not check what its name says, or a change that does not change the behaviour (an equivalent mutant): each is read by
// a person. The file is changed in place and put back (`git checkout`), so run it on a tree where the file has no uncommitted changes.
//   node scripts/auto-mutate.mjs <source file> "<test file> [<test file> ...]" [--limit 60] [--seed 1] [--runner vitest|node]
//   FILTER=<regex> only the lines whose text matches; MUTATION_TIMEOUT_MS=<ms> the time one run of the tests may take (a change can make a loop that never ends)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { limit: { type: "string", default: "60" }, seed: { type: "string", default: "1" }, runner: { type: "string", default: "vitest" }, cwd: { type: "string", default: "." } },
});
const [file, tests] = positionals;
if (!file || !tests) {
  console.error('usage: node scripts/auto-mutate.mjs <source file> "<test files>" [--limit N] [--seed S] [--runner vitest|node] [--cwd DIR]');
  process.exit(2);
}
const cwd = values.cwd;
const original = readFileSync(`${cwd}/${file}`, "utf8");
const lines = original.split("\n");

/** The operators: what to look for in a line, and what to put there instead. Only places that stay valid code. */
const operators = [
  { name: "=== to !==", find: / === /g, put: " !== " },
  { name: "!== to ===", find: / !== /g, put: " === " },
  { name: "> to >=", find: / > (?=[\w(])/g, put: " >= " },
  { name: ">= to >", find: / >= /g, put: " > " },
  { name: "< to <=", find: / < (?=[\w(])/g, put: " <= " },
  { name: "<= to <", find: / <= /g, put: " < " },
  { name: "&& to ||", find: / && /g, put: " || " },
  { name: "|| to &&", find: / \|\| /g, put: " && " },
  { name: "true to false", find: /\btrue\b/g, put: "false" },
  { name: "false to true", find: /\bfalse\b/g, put: "true" },
  { name: "+ to -", find: / \+ (?=[\w(])/g, put: " - " },
  { name: "- to +", find: / - (?=[\w(])/g, put: " + " },
  { name: "number up", find: /(?<![\w."'`$-])([1-9]\d{0,5})(?![\w."'`:])/g, put: (m) => String(Number(m) + 1) },
  { name: "!x to x", find: /(?<![=!])!(?=[\w(])/g, put: "" },
];

/** Lines that are not behaviour: comments, imports, types, strings only. */
const skip = (line) => /^\s*(\/\/|\*|\/\*|import |export type |export interface |interface |type )/.test(line) || line.trim() === "";

const candidates = [];
for (const [index, line] of lines.entries()) {
  if (skip(line) || (process.env.FILTER && !new RegExp(process.env.FILTER).test(line))) continue;
  const code = line.replace(/\/\/.*$/, "").replace(/(["'`])(?:\\.|(?!\1).)*\1/g, (m) => "_".repeat(m.length)); // look at the code, not at strings or comments
  for (const operator of operators) {
    for (const match of code.matchAll(operator.find)) {
      const at = match.index ?? 0;
      const replacement = typeof operator.put === "function" ? operator.put(match[1] ?? match[0]) : operator.put;
      const text =
        typeof operator.put === "function" ? line.slice(0, at) + replacement + line.slice(at + (match[1] ?? match[0]).length) : line.slice(0, at) + replacement + line.slice(at + match[0].length);
      candidates.push({ line: index + 1, name: operator.name, text });
    }
  }
}

// a seeded sample, so that a run can be repeated
let state = Number(values.seed) >>> 0;
const next = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const chosen = [...candidates]
  .sort(() => next() - 0.5)
  .slice(0, Number(values.limit))
  .sort((a, b) => a.line - b.line);

const runTests = () => {
  const command =
    values.runner === "node"
      ? ["node", ["--disable-warning=ExperimentalWarning", "--import", "./test/support/isolate-home.ts", "--test", "--test-timeout=120000", ...tests.split(" ")]]
      : ["npx", ["vitest", "run", "--bail", "1", ...tests.split(" ")]];
  return spawnSync(command[0], command[1], { cwd, encoding: "utf8", timeout: Number(process.env.MUTATION_TIMEOUT_MS ?? 300_000), env: { ...process.env, FUZZ_ROUNDS: "2", FUZZ_STEPS: "8" } }).status;
};

if (runTests() !== 0) {
  console.error("the tests do not pass before any change: nothing to measure");
  process.exit(2);
}
console.log(`${candidates.length} possible changes in ${file}, trying ${chosen.length}`);
const survivors = [];
try {
  for (const [n, candidate] of chosen.entries()) {
    const mutated = [...lines];
    mutated[candidate.line - 1] = candidate.text;
    writeFileSync(`${cwd}/${file}`, mutated.join("\n"));
    const status = runTests();
    const killed = status !== 0;
    console.log(`${killed ? "caught  " : "SURVIVED"} ${String(n + 1).padStart(3)}/${chosen.length} line ${candidate.line} (${candidate.name}): ${candidate.text.trim().slice(0, 110)}`);
    if (!killed) survivors.push(candidate);
  }
} finally {
  writeFileSync(`${cwd}/${file}`, original);
}
console.log(`\n${chosen.length - survivors.length} of ${chosen.length} caught; ${survivors.length} survived`);
for (const s of survivors) console.log(`  line ${s.line} (${s.name}): ${lines[s.line - 1]?.trim().slice(0, 120)}`);
process.exit(0);
