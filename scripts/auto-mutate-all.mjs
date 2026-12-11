#!/usr/bin/env node
// Runs the automatic mutation test (auto-mutate.mjs) over the files of scripts/mutation-targets.json, one after the other, and keeps one report for each in the directory
// (default /tmp/mutation-report). A long job (hours): it changes each file in place for a few minutes and puts it back. Run it on a clean tree, with nothing else editing it.
//   node scripts/auto-mutate-all.mjs [report directory] [--only <part of a file name>] [--tree <a copy of the repository: the files are changed there, not here>]
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
const tree = args.includes("--tree") ? args[args.indexOf("--tree") + 1] : ".";
const directory = args[0] && !args[0].startsWith("--") ? args[0] : "/tmp/mutation-report";
mkdirSync(directory, { recursive: true });
const targets = JSON.parse(readFileSync(new URL("./mutation-targets.json", import.meta.url), "utf8")).filter((target) => !only || new RegExp(only).test(target.file));
const summary = [];
for (const target of targets) {
  const started = Date.now();
  const result = spawnSync(
    "node",
    [
      new URL("./auto-mutate.mjs", import.meta.url).pathname,
      target.file,
      target.tests,
      "--limit",
      String(target.limit ?? 40),
      "--cwd",
      target.cwd ? `${tree}/${target.cwd}` : tree,
      "--runner",
      target.runner ?? "vitest",
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const report = `${result.stdout}${result.stderr}`;
  writeFileSync(join(directory, `${target.file.replaceAll("/", "__")}.txt`), report);
  const line = report.split("\n").find((text) => / of \d+ caught/.test(text)) ?? "no result (the tests do not pass before a change, or the run failed)";
  summary.push(`${target.file}: ${line.trim()} (${Math.round((Date.now() - started) / 60000)} min)`);
  writeFileSync(join(directory, "SUMMARY.txt"), `${summary.join("\n")}\n`);
  console.log(summary.at(-1));
}
