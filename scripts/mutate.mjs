#!/usr/bin/env node
// Mutation checks: put one fixed bug back at a time and require that the tests fail.
// A mutation that survives means the tests no longer guard that rule. Tests run with vitest, or node --test for code/.
//   node scripts/mutate.mjs            all mutations
//   MUTATION_FILTER=BUG-A node scripts/mutate.mjs   only ids containing the filter
// The source file is always restored, also when the run is interrupted.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const MUTATIONS = [
  {
    id: "BUG-A1 arguments that are JSON but not an object pass as a call",
    file: "packages/llm/src/chat/stream.ts",
    from: 'return typeof value === "object" && value !== null && !Array.isArray(value) ? { ok: true, value: value as Record<string, unknown> } : { ok: false };',
    to: "return { ok: true, value: value as Record<string, unknown> };",
    tests: ["packages/llm/test/bad-tool-args.test.ts"],
  },
  {
    id: "BUG-A1 unparsable arguments pass on as raw text",
    file: "packages/llm/src/chat/stream.ts",
    from: 'yield { type: "tool_call_invalid", id, name: draft.name, reason: "not_an_object", raw: draft.args };',
    to: "calls.push({ id, name: draft.name, args: draft.args });",
    tests: ["packages/llm/test/bad-tool-args.test.ts", "packages/llm/test/stream.test.ts"],
  },
  {
    id: "BUG-A1 pieces without an index are glued into one call",
    file: "packages/llm/src/chat/stream.ts",
    from: "if (piece.id && current?.id && piece.id !== current.id) unindexed++;",
    to: "void current;",
    tests: ["packages/llm/test/bad-tool-args.test.ts"],
  },
  {
    id: "BUG-A3 stored text arguments go to the wire as they are",
    file: "packages/llm/src/chat/request.ts",
    from: 'return isObject(JSON.parse(args)) ? args : "{}";',
    to: "return args;",
    tests: ["packages/llm/test/bad-tool-args.test.ts", "packages/agent/test/bad-tool-args-replay.test.ts"],
  },
  {
    id: "BUG-A2 the kernel runs calls whose arguments are not an object",
    file: "packages/kernel/src/loop.ts",
    from: "if (isPlainObject(event.call.args)) calls.push(event.call);",
    to: "if (true) calls.push(event.call);",
    tests: ["packages/kernel/test/invalid-calls.test.ts"],
  },
  {
    id: "BUG-A2 only the last invalid call is answered",
    file: "packages/kernel/src/loop.ts",
    from: "for (const call of turn.invalid) {",
    to: "for (const call of turn.invalid.slice(-1)) {",
    tests: ["packages/kernel/test/invalid-calls.test.ts"],
  },
  {
    id: "BUG-B1 next() runs the inner chain again on every call",
    file: "packages/kernel/src/hooks.ts",
    from: "const next = () => (started ??= inner());",
    to: "const next = () => (started = inner());",
    tests: ["packages/kernel/test/plugin-chain-probe.test.ts"],
  },
  {
    id: "BUG-B3 observers are told about what observers emit",
    file: "packages/kernel/src/hooks.ts",
    from: "if (observing) return;",
    to: "",
    tests: ["packages/kernel/test/plugin-chain-probe.test.ts"],
  },
  {
    id: "BUG-B4 cancel waits for a wrapper that never answers",
    file: "packages/kernel/src/loop.ts",
    from: "const ran = await untilAborted(hooks.toolRun({ ...call, args }, base), controller.signal);",
    to: "const ran = await hooks.toolRun({ ...call, args }, base);",
    tests: ["packages/kernel/test/plugin-chain-probe.test.ts"],
  },
  {
    id: "BUG-C1/C2 any older result with the same id counts as an answer",
    file: "packages/kernel/src/loop.ts",
    from: "const after = branch.slice(last + 1);",
    to: "const after = branch;",
    tests: ["packages/agent/test/hunt-tool-ids.test.ts"],
  },
  {
    id: "BUG-C3/C5 call ids are not made unique",
    file: "packages/kernel/src/loop.ts",
    from: "for (let n = 2; used.has(candidate); n++)",
    to: "for (let n = 2; false; n++)",
    tests: ["packages/agent/test/hunt-tool-ids.test.ts"],
  },
  {
    id: "BUG-C6 the wire sends calls without results",
    file: "packages/llm/src/chat/request.ts",
    from: 'out.push(answers.get(call.id) ?? { role: "tool", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: NO_RESULT }], ts: message.ts });',
    to: "const answer = answers.get(call.id); if (answer) out.push(answer);",
    tests: ["packages/llm/test/pair-results.test.ts", "packages/agent/test/hunt-tool-ids.test.ts"],
  },
  {
    id: "BUG-C6 the wire keeps results that stand alone",
    file: "packages/llm/src/chat/request.ts",
    from: 'if (message.role === "tool") continue; // a result',
    to: 'if (message.role === "tool") { out.push(message); continue; } // a result',
    tests: ["packages/llm/test/pair-results.test.ts"],
  },
  {
    id: "BUG-C4 a name repeated in every piece is appended again",
    file: "packages/llm/src/chat/stream.ts",
    from: "if (piece.function?.name && piece.function.name !== draft.name) draft.name += piece.function.name;",
    to: "if (piece.function?.name) draft.name += piece.function.name;",
    tests: ["packages/agent/test/hunt-tool-ids.test.ts"],
  },
  {
    id: "BUG-D1 a tool.before hook may rewrite arguments into a non-object",
    file: "packages/kernel/src/hooks.ts",
    from: 'if (typeof decision.args !== "object" || decision.args === null || Array.isArray(decision.args)) {',
    to: "if (false) {",
    tests: ["packages/agent/test/hunt-hooks-tools.test.ts"],
  },
  {
    id: "BUG-D2 cancel waits for a tool.before hook that never answers",
    file: "packages/kernel/src/loop.ts",
    from: "if (checked === ABORTED || controller.signal.aborted) return errorResult(CANCELLED_RESULT);",
    to: "if (checked === ABORTED) await new Promise(() => undefined);",
    tests: ["packages/agent/test/hunt-hooks-tools.test.ts"],
  },
  {
    id: "BUG-D3 a malformed tool result goes into the log",
    file: "packages/kernel/src/loop.ts",
    from: "return validResult(hooks.toolAfter(call, validResult(ran)));",
    to: "return hooks.toolAfter(call, ran);",
    tests: ["packages/agent/test/hunt-hooks-tools.test.ts"],
  },
  {
    id: "BUG-E1 replay gives repeated call ids one card",
    file: "code/src/acp/replay.ts",
    // the source text holds a template literal; built from pieces so it is not read as a forgotten template here
    from: ["const id = count === 1 ? part.id : `", "$", "{part.id}~", "$", "{count}`;"].join(""),
    to: "const id = part.id;",
    runner: "node",
    tests: ["code/test/acp/replay-repeated-ids.test.ts"],
  },
];

const filter = process.env.MUTATION_FILTER ?? "";
const selected = MUTATIONS.filter((mutation) => mutation.id.includes(filter));
let restore;
const restoreNow = () => {
  if (restore) restore();
  restore = undefined;
};
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    restoreNow();
    process.exit(130);
  });
}

const rows = [];
for (const mutation of selected) {
  const original = readFileSync(mutation.file, "utf8");
  const count = original.split(mutation.from).length - 1;
  if (count !== 1) {
    rows.push([mutation.id, `NOT APPLIED (pattern found ${count} times)`]);
    continue;
  }
  restore = () => writeFileSync(mutation.file, original);
  writeFileSync(mutation.file, original.replace(mutation.from, mutation.to));
  let caught;
  try {
    if (mutation.runner === "node") execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--test", ...mutation.tests], { stdio: "ignore", timeout: 300_000 });
    else execFileSync("npx", ["vitest", "run", ...mutation.tests], { stdio: "ignore", timeout: 300_000 });
    caught = false;
  } catch {
    caught = true;
  } finally {
    restoreNow();
  }
  rows.push([mutation.id, caught ? "caught" : "SURVIVED"]);
}

for (const [id, outcome] of rows) console.log(`${outcome.padEnd(10)} ${id}`);
const bad = rows.filter(([, outcome]) => outcome !== "caught").length;
console.log(`${rows.length - bad} of ${rows.length} caught`);
process.exit(bad === 0 ? 0 : 1);
