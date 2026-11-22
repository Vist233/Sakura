import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { openAgentSession } from "../src/agent-session.ts";
import type { AgentSession } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { createLocalEnvironment } from "../src/framework.ts";
import type { Environment, ToolCall, ToolResult } from "../src/framework.ts";
import { MAX_TOOL_PREVIEW, TOOL_OUTPUT } from "../src/output-preview.ts";
import { createToolOutputObserver, PREVIEW_INTERVAL_MS } from "../src/tool-output.ts";
import { makeSandbox } from "./support/harness.ts";
import { scriptedClient } from "./support/scripted-client.ts";

async function openWith(directory: string, command: string, environment?: Environment): Promise<AgentSession> {
  return openAgentSession({
    settings: DEFAULT_SETTINGS,
    provider: "scripted",
    sessionId: "output",
    sessionFile: join(directory, "session.jsonl"),
    cwd: directory,
    permissions: "full-access",
    redaction: false,
    env: {},
    clients: { agent: scriptedClient([{ toolCalls: [{ name: "bash", id: "output", args: { command } }] }, { text: "done" }]) },
    ...(environment ? { makeEnvironment: async () => environment } : {}),
  });
}

async function previewsOf(session: AgentSession): Promise<{ previews: Array<{ output: string; at: number }>; final: string }> {
  const handle = session.agent.run("run it");
  const previews: Array<{ output: string; at: number }> = [];
  let final = "";
  for await (const event of handle.events) {
    if (event.type === "plugin" && event.name === TOOL_OUTPUT) previews.push({ output: (event.data as { output: string }).output, at: Date.now() });
    if (event.type === "tool_end") final = JSON.stringify(event.result.content);
  }
  assert.equal((await handle.result).reason, "done");
  return { previews, final };
}

/** The observer's plugin with a stand-in for the agent: one bash call that ends when `release` is called. */
function observerAlone(intervalMs: number) {
  const emitted: string[] = [];
  const observer = createToolOutputObserver({ intervalMs });
  let run: ((call: ToolCall, next: () => Promise<ToolResult>) => Promise<ToolResult>) | undefined;
  observer.plugin.setup!({ emit: (data: unknown) => emitted.push((data as { output: string }).output), on: (_name: string, handler: typeof run) => (run = handler) } as never);
  let release!: () => void;
  const finished = run!({ id: "call", name: "bash", args: { command: "x" } } as ToolCall, () => new Promise((resolve) => (release = () => resolve({ content: [], isError: false } as ToolResult))));
  return { emitted, observe: (output: string) => observer.observe("call", output), end: async () => (release(), await finished) };
}

it("sends the first output at once, then at most one preview per interval with only the latest output", async () => {
  const { emitted, observe, end } = observerAlone(40);
  observe("a");
  assert.deepEqual(emitted, ["a"]);
  observe("ab");
  observe("abc");
  assert.deepEqual(emitted, ["a"], "output inside the interval waits");
  await sleep(80);
  assert.deepEqual(emitted, ["a", "abc"], "only the latest waiting output is sent");
  observe("abc");
  await sleep(80);
  assert.deepEqual(emitted, ["a", "abc"], "the same text is not sent twice");
  observe("abcd");
  await end();
  observe("abcde");
  await sleep(80);
  assert.ok(emitted.length <= 3, "nothing is sent for a call that has ended");
  assert.ok(!emitted.includes("abcde"));
});

it("a preview still waiting when the command ends is dropped: the result follows at once", async () => {
  const { emitted, observe, end } = observerAlone(40);
  observe("first");
  observe("waiting");
  await end();
  await sleep(80);
  assert.deepEqual(emitted, ["first"]);
});

it("bounds a flood of previews and keeps the final result authoritative", async () => {
  const sandbox = await makeSandbox();
  const environment = createLocalEnvironment(sandbox.directory);
  environment.exec = async (_command, options) => {
    for (let index = 0; index < 1000; index++) options.onOutput?.(`${"x".repeat(MAX_TOOL_PREVIEW)}${index}`);
    return { exitCode: 0, output: "FINAL", timedOut: false };
  };
  const session = await openWith(sandbox.directory, "synthetic", environment);
  try {
    const { previews, final } = await previewsOf(session);
    assert.equal(previews.length, 1, "a burst inside one interval sends one preview");
    assert.ok(previews.every(({ output }) => output.length <= MAX_TOOL_PREVIEW));
    assert.match(final, /FINAL/);
    assert.doesNotMatch(JSON.stringify(await session.agent.log.branch()), /xxxxxxxxxx/, "previews never reach the log");
  } finally {
    await session.close();
    await sandbox.cleanup();
  }
});

it("a real command that prints for a while keeps updating, no faster than the interval, until it ends", async () => {
  const sandbox = await makeSandbox();
  const session = await openWith(sandbox.directory, "for i in $(seq 1 40); do echo line$i; sleep 0.03; done");
  try {
    const started = Date.now();
    const { previews, final } = await previewsOf(session);
    const elapsed = Date.now() - started;
    assert.ok(previews.length >= 3, `the preview keeps moving (${previews.length} previews)`);
    // 40 lines would be 40 previews unthrottled; delivery can bunch events, so bound the count by the run's length
    assert.ok(previews.length <= Math.ceil(elapsed / PREVIEW_INTERVAL_MS) + 1, `${previews.length} previews in ${elapsed} ms`);
    assert.ok(previews.at(-1)!.output.length > previews[0]!.output.length, "later previews show more output");
    assert.match(final, /line40/);
  } finally {
    await session.close();
    await sandbox.cleanup();
  }
});
