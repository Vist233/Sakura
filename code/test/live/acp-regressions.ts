// Opt-in live acceptance: the built executable, real SDK pipes, real model and real files.
// Usage: node test/live/acp-regressions.ts EXISTING_OUTPUT_DIRECTORY [MODEL]
// Reads only the configured CommandCode endpoint/preset; credentials stay in child environment.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import type { RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk";
import { readConfigFile } from "../../src/config.ts";
import { VirtualTerminal } from "../support/vt.ts";

const [outputArgument, modelArgument, phase] = process.argv.slice(2);
if (phase !== undefined && phase !== "terminal" && phase !== "extensions") throw new Error("The optional phase must be terminal or extensions.");
if (!outputArgument) throw new Error("usage: acp-regressions.ts OUTPUT_DIRECTORY [MODEL]");
const output = await realpath(resolve(outputArgument));
const workspace = await realpath(new URL("../../../../", import.meta.url));
assert.ok(output !== workspace && !output.startsWith(workspace + sep), "Live evidence must stay outside the independent workspace.");
const provider = readConfigFile(join(process.env.SAKURA_HOME ?? join(homedir(), ".sakura"), "config.toml")).providers.commandcode;
if (!provider || !process.env[provider.keyEnv]) throw new Error("Configured CommandCode credentials are required.");
const model = modelArgument ?? provider.model;
const root = await mkdtemp(join(output, "live-acp-"));
const home = join(root, "home");
const work = join(root, "work");
await mkdir(home);
await mkdir(work);
await writeFile(
  join(work, "AGENTS.md"),
  "Only work on synthetic files in this directory. Never access parent directories or the network. Use read/edit/write tools, not bash. If a tool is denied, stop without trying another tool.\n",
);
await writeFile(
  join(home, "config.toml"),
  [
    'provider = "commandcode"',
    'thinking = "off"',
    "max_tokens = 4096",
    "[providers.commandcode]",
    `base_url = ${JSON.stringify(provider.baseUrl)}`,
    `model = ${JSON.stringify(model)}`,
    `key_env = ${JSON.stringify(provider.keyEnv)}`,
    `compat = ${JSON.stringify(provider.compat)}`,
    `images = ${JSON.stringify(provider.images ?? true)}`,
  ].join("\n"),
);

const before = "alpha=1\nbeta=2\ngamma=3\ndelta=4\nepsilon=5\nzeta=6\n";
const after = before.replace("beta=2", "beta=20").replace("delta=4", "delta=40");
await writeFile(join(work, "sample.txt"), before);
const report: Array<{ test: string; passed: boolean; detail: string }> = [];
let policy: "allow" | "reject" | "hold" = "allow";
let observedPermission: (() => void) | undefined;
const selected = (optionId: string): RequestPermissionResponse => ({ outcome: { outcome: "selected", optionId } });

function launch() {
  const child = spawn(process.execPath, [new URL("../../dist/code/bin/sakuracode.mjs", import.meta.url).pathname, "acp", "--permissions", "manual"], {
    cwd: work,
    env: { PATH: process.env.PATH, HOME: root, SAKURA_HOME: home, [provider!.keyEnv]: process.env[provider!.keyEnv] },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exit = new Promise<number | null>((done) => child.once("exit", done));
  child.stderr.resume(); // Do not persist headers or model diagnostics in a live acceptance report.
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 180_000);
  const updates: SessionNotification["update"][] = [];
  const connection = client()
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    })
    .onRequest(methods.client.session.requestPermission, async ({ signal }) => {
      observedPermission?.();
      if (policy !== "hold") return selected(policy === "allow" ? "allow-once" : "reject");
      return new Promise<RequestPermissionResponse>((done) => {
        const abort = () => done({ outcome: { outcome: "cancelled" } });
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  return {
    connection,
    updates,
    async stop() {
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        await exit;
      } finally {
        clearTimeout(kill);
        clearTimeout(watchdog);
      }
    },
  };
}

let running = launch();
const prompt = (sessionId: string, text: string) => running.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
const initialize = () => running.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
const fileDiffs = () => running.updates.flatMap((update) => (update.sessionUpdate === "tool_call_update" ? (update.content?.filter((part) => part.type === "diff") ?? []) : []));
const marker = "SYNTHETIC_SAKURA_72941";
try {
  if (phase === undefined) {
    await initialize();
    const { sessionId } = await running.connection.agent.request(methods.agent.session.new, { cwd: work, mcpServers: [] });
    assert.equal(
      (
        await prompt(
          sessionId,
          "Use read to inspect sample.txt. Use ONE edit call containing TWO replacements: beta=2 to beta=20, delta=4 to delta=40. Preserve every other byte. Use write to create notes.txt with exactly LIVE_APPROVED followed by a newline. Do not use bash. Then stop.",
        )
      ).stopReason,
      "end_turn",
    );
    assert.equal(await readFile(join(work, "sample.txt"), "utf8"), after);
    assert.equal(await readFile(join(work, "notes.txt"), "utf8"), "LIVE_APPROVED\n");
    const liveDiffs = fileDiffs();
    assert.ok(liveDiffs.some((diff) => diff.path === join(work, "sample.txt") && diff.oldText === before && diff.newText === after));
    assert.ok(liveDiffs.some((diff) => diff.path === join(work, "notes.txt") && diff.oldText === null && diff.newText === "LIVE_APPROVED\n"));
    report.push({ test: "live edits and approval", passed: true, detail: "Exact file bytes and complete edit/new-file diffs matched." });

    await Promise.all([
      running.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "reasoning_effort", value: "low" }),
      running.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "reasoning_effort", value: "high" }),
    ]);
    await running.stop();
    await writeFile(join(work, "sample.txt"), "unrelated later content\n");
    running = launch();
    await initialize();
    const loaded = await running.connection.agent.request(methods.agent.session.load, { sessionId, cwd: work, mcpServers: [] });
    assert.deepEqual(fileDiffs(), liveDiffs);
    assert.equal(loaded.configOptions?.find((option) => option.id === "reasoning_effort")?.currentValue, "high");
    report.push({ test: "cold replay and overlapping configuration", passed: true, detail: "Historic diffs survived a process restart and external file mutation; final High selection persisted." });
    await running.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "reasoning_effort", value: "off" });

    await prompt(sessionId, `Remember this synthetic marker for later: ${marker}. Reply READY. No tools.`);
    await prompt(sessionId, "A second synthetic turn. Reply SECOND_READY. No tools.");
    const compactStart = running.updates.length;
    await prompt(sessionId, "/compact");
    assert.ok(
      running.updates.slice(compactStart).some((update) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text.includes("Context compacted")),
      "Manual compaction must emit its actual event.",
    );
    const recallStart = running.updates.length;
    await prompt(sessionId, "Reply with only the synthetic marker you were asked to remember. No tools.");
    const recalled = running.updates
      .slice(recallStart)
      .flatMap((update) => (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : []))
      .join("");
    assert.ok(recalled.includes(marker), "The summarized marker must survive compaction.");
    report.push({ test: "live manual compaction and recall", passed: true, detail: "A real compaction event was emitted and the older synthetic marker survived continuation." });

    policy = "reject";
    let requests = 0;
    observedPermission = () => {
      requests++;
    };
    await prompt(sessionId, "Use write to create rejected.txt containing SHOULD_NOT_EXIST. If denied, stop immediately without retrying or using another tool.");
    assert.ok(requests > 0, "the real model requested permission");
    await assert.rejects(readFile(join(work, "rejected.txt")), { code: "ENOENT" });
    report.push({ test: "live rejection", passed: true, detail: "A denied model-generated tool call did not create its file." });

    policy = "hold";
    const permission = new Promise<void>((done) => {
      observedPermission = done;
    });
    const pending = prompt(sessionId, "Use write to create cancelled.txt containing SHOULD_NOT_EXIST. Wait for approval.");
    await Promise.race([
      permission,
      pending.then(() => {
        throw new Error("The model ended without requesting approval.");
      }),
    ]);
    await running.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    assert.equal((await pending).stopReason, "cancelled");
    await assert.rejects(readFile(join(work, "cancelled.txt")), { code: "ENOENT" });
    policy = "allow";
    observedPermission = undefined;
    const continuationStart = running.updates.length;
    assert.equal((await prompt(sessionId, "Do not use tools. Reply exactly LIVE_RESUMED.")).stopReason, "end_turn");
    const continuation = running.updates
      .slice(continuationStart)
      .flatMap((update) => (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : []))
      .join("");
    assert.ok(continuation.includes("LIVE_RESUMED"));
    report.push({ test: "live cancellation and continuation", passed: true, detail: "Pending approval was cancelled without writing; the same session accepted the next prompt." });
  }
  if (phase === "extensions") {
    await writeFile(join(work, "AGENTS.md"), "Only work in this synthetic directory. Do not access parents, credentials or the network. Run only the exact commands requested.\n");
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAmUlEQVR4nO3QMREAIBDAsPdvAwe4QgXIyECH7L3OWfv+bHSA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AHaA0T30v5S8ECeAAAAAElFTkSuQmCC";
    await writeFile(join(work, "pixel.png"), Buffer.from(data, "base64"));
    await initialize();
    const { sessionId } = await running.connection.agent.request(methods.agent.session.new, { cwd: work, mcpServers: [] });
    await prompt(sessionId, "Use read to read pixel.png exactly once. No other tools. Then reply IMAGE_DONE.");
    assert.ok(
      running.updates.some(
        (update) => update.sessionUpdate === "tool_call_update" && update.content?.some((part) => part.type === "content" && part.content.type === "image" && part.content.data === data),
      ),
    );
    report.push({ test: "live image delivery", passed: true, detail: "A real model read a synthetic PNG; exact image bytes crossed the SDK boundary." });
    const start = running.updates.length;
    await prompt(sessionId, "Use bash exactly once to run: printf LIVE_EARLY; sleep 2; printf LIVE_LATE . Do not include the final period in the command. No other tools. Then reply STREAM_DONE.");
    const toolUpdates = running.updates.slice(start).filter((update) => update.sessionUpdate === "tool_call_update");
    assert.ok(toolUpdates.some((update) => update.status === "in_progress" && JSON.stringify(update.rawOutput).includes("LIVE_EARLY")));
    assert.ok(toolUpdates.some((update) => update.status === "completed" && JSON.stringify(update.rawOutput).includes("LIVE_EARLYLIVE_LATE")));
    report.push({ test: "live incremental command output", passed: true, detail: "Real shell output arrived on an in-progress tool card before the completed output." });
  }
  await running.stop();

  if (phase !== "extensions") {
    const configPath = join(home, "config.toml");
    await writeFile(
      configPath,
      (await readFile(configPath, "utf8")).replace("[providers.commandcode]", "cache_ttl_minutes = 1\nauto_compact_min_tokens = 1000\nauto_compact_idle = true\n[providers.commandcode]"),
    );
    const steps = join(root, "terminal-steps.json");
    const terminalOutput = join(root, "terminal.bin");
    await writeFile(
      steps,
      JSON.stringify([
        { expect: "sakuracode" },
        { send: "/thinking\r" },
        { expect: "Enter select" },
        { send: "\u001b[B\r" },
        { expect: "Thinking: low" },
        { send: "/thinking off\r" },
        { expect: "Thinking: off" },
        { send: "Use write to create cli-approved.txt with exactly LIVE_CLI_APPROVED followed by a newline. Do not use other tools. Then reply exactly CLI_FINISHED.\r" },
        { expect: "Approve write\\?", timeout: 90 },
        { send: "\u001b[B" },
        { expect: "› Reject" },
        { send: "\u001b[A\r" },
        { expect: "CLI_FINISHED", timeout: 90 },
        { send: `Remember this synthetic marker for later: ${marker}. Reply MARKER_READY. No tools.\r` },
        { expect: "• MARKER_READY", timeout: 90 },
        { send: `\u001b[200~Synthetic padding for idle compaction. ${"record=value ".repeat(1800)} Reply PADDING_READY. No tools.\u001b[201~` },
        { send: "\r" },
        { expect: "• PADDING_READY", timeout: 90 },
        { expect: "compacted after 1 min idle", timeout: 240 },
        { send: "Reply NONCE_CONFIRMED: followed by the synthetic marker you were asked to remember. No tools.\r" },
        { expect: `NONCE_CONFIRMED: ?${marker}`, timeout: 90 },
        { send: "/exit\r" },
        { expect: "Resume it with", timeout: 10 },
      ]),
    );
    const terminal = spawnSync(
      "python3",
      [
        "-I",
        new URL("../pty/drive.py", import.meta.url).pathname,
        steps,
        terminalOutput,
        "80",
        "24",
        work,
        "--",
        process.execPath,
        new URL("../../dist/code/bin/sakuracode.mjs", import.meta.url).pathname,
        "--permissions",
        "manual",
      ],
      {
        env: { PATH: process.env.PATH, HOME: root, SAKURA_HOME: home, TERM: "xterm-256color", [provider.keyEnv]: process.env[provider.keyEnv] },
        encoding: "utf8",
        timeout: 480_000,
      },
    );
    assert.equal(terminal.status, 0, "The real-model terminal driver must complete every step.");
    assert.equal(await readFile(join(work, "cli-approved.txt"), "utf8"), "LIVE_CLI_APPROVED\n");
    const screen = new VirtualTerminal(80, 24);
    screen.write(await readFile(terminalOutput, "utf8"));
    assert.ok(screen.text().includes("CLI_FINISHED"));
    report.push({ test: "live model in a real terminal", passed: true, detail: "The model requested write approval; arrow selection and Enter executed it and /exit saved the session." });
    assert.ok(screen.text().includes("compacted after 1 min idle"));
    report.push({
      test: "live CLI thinking and idle compaction",
      passed: true,
      detail: "Arrow-based thinking selection worked. A configured one-minute idle compaction emitted its event and preserved a synthetic marker in the next reply.",
    });
  }
} finally {
  await running.stop();
  await writeFile(join(root, "report.json"), JSON.stringify({ model, report }, null, 2));
  console.log(JSON.stringify({ root, model, report }, null, 2));
}
