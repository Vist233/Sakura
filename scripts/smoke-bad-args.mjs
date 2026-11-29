#!/usr/bin/env node
// Smoke test for the broken-arguments bug with the real CLI (code/bin/sakuracode.mjs from source).
// A local fake upstream checks every request the way GLM does (each tool_calls[].function.arguments must be the
// text of one JSON object, otherwise 400) and answers the first request of a session with a tool call whose
// arguments are broken. Pass: both runs of the session (exec, then exec --resume) exit 0, and no request was refused.
//   node scripts/smoke-bad-args.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// SMOKE_CLI runs another build (for example the installed release) to show the test fails there.
const CLI = process.env.SMOKE_CLI ?? new URL("../code/bin/sakuracode.mjs", import.meta.url).pathname;
const BROKEN = [
  ["cut short", '{"command":"ls -la /tmp'],
  ["broken character", '{"command":"ls"�}'],
  ["array", "[1,2]"],
  ["doubled piece", '{"command":"ls"{"command":"ls"}'],
];

function invalidArguments(body) {
  for (const [index, message] of (body.messages ?? []).entries()) {
    for (const call of message.tool_calls ?? []) {
      try {
        const value = JSON.parse(call.function.arguments);
        if (typeof value !== "object" || value === null || Array.isArray(value)) return `messages[${index}] arguments is not an object`;
      } catch {
        return `messages[${index}].tool_calls[0].function.arguments must be a valid JSON object string`;
      }
    }
  }
  return undefined;
}

const sse = (chunks) => chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join("");
const delta = (value, finish = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });

function startUpstream(broken) {
  const state = { requests: 0, refused: [] };
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (piece) => (text += piece));
    request.on("end", () => {
      const body = JSON.parse(text);
      state.requests++;
      const problem = invalidArguments(body);
      if (problem) {
        state.refused.push(problem);
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Validation: ${problem}`, type: "invalid_request_error" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const first = state.requests === 1;
      response.end(
        first
          ? sse([delta({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: broken } }] }), delta({}, "tool_calls"), "[DONE]"])
          : sse([delta({ content: "ok" }), delta({}, "stop"), "[DONE]"]),
      );
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port })));
}

function runCli(args, cwd, home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: home, SAKURA_HOME: join(home, ".sakura"), SMOKE_KEY: "local-test-key" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (piece) => (output += piece));
    child.stderr.on("data", (piece) => (output += piece));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

let failed = 0;
for (const [label, broken] of BROKEN) {
  const home = mkdtempSync(join(tmpdir(), "sakura-smoke-"));
  const { server, state, port } = await startUpstream(broken);
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(home, ".sakura"), { recursive: true });
    writeFileSync(
      join(home, ".sakura", "config.toml"),
      `provider = "smoke"\n\n[providers.smoke]\nbase_url = "http://127.0.0.1:${port}/v1"\nmodel = "fake"\nkey_env = "SMOKE_KEY"\ncontext_window = 100000\n`,
    );
    const first = await runCli(["exec", "--yolo", "-q", "first question"], home, home);
    const second = await runCli(["exec", "--yolo", "-q", "--resume", "last", "second question"], home, home);
    const ok = first.code === 0 && second.code === 0 && state.refused.length === 0;
    if (!ok) failed++;
    console.log(`${ok ? "pass" : "FAIL"}  ${label}: exit ${first.code}/${second.code}, requests ${state.requests}, refused ${state.refused.length}`);
    if (!ok) console.log(`      ${(first.output + second.output).trim().split("\n").slice(-6).join("\n      ")}`);
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}
console.log(failed === 0 ? `all ${BROKEN.length} passed` : `${failed} of ${BROKEN.length} failed`);
process.exit(failed === 0 ? 0 : 1);
