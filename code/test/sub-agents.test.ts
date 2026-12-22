// Sub-agents are on in sakuracode, with no limit on their number, and a run is not over while one of them works: its report reaches the agent in the same run,
// on the screen, in exec and in an editor alike. Real agent, real session, scripted model.
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openAgentSession } from "../src/agent-session.ts";
import type { AgentSession, AgentSessionRequest } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { runExec } from "../src/exec-mode.ts";
import { ProviderError } from "../src/framework.ts";
import type { Event, LlmClient, LlmRequest, Plugin } from "../src/framework.ts";
import type { FauxTurn } from "../src/framework-testing.ts";
import { createRunDriver } from "../src/run-driver.ts";
import { createSessionStore } from "../src/session-store.ts";
import { createTranscript } from "../src/transcript.ts";
import { makeSandbox } from "./support/harness.ts";
import type { Sandbox } from "./support/harness.ts";
import { scriptedClient } from "./support/scripted-client.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits for it, and fails instead of hanging when it never comes. */
async function until(what: () => boolean): Promise<void> {
  for (const end = Date.now() + 5000; !what(); await sleep(5)) if (Date.now() > end) throw new Error("it never came");
}
const isChild = (request: LlmRequest) => request.system.includes("You are a sub-agent");
const said = (request: LlmRequest) => request.messages.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join("")).join("\n");
const delegate = (...messages: string[]): FauxTurn => ({ toolCalls: messages.map((message) => ({ name: "delegate", args: { message, background: true } })) });

/** The agent and its sub-agents talk to one scripted model; a reply to a sub-agent takes `childMs` (it ends at once when it is cancelled). */
function model(parent: (n: number, request: LlmRequest) => FauxTurn, child: (n: number, request: LlmRequest) => FauxTurn, childMs = 0) {
  const count = { parent: 0, child: 0, aborted: 0 };
  const requests: LlmRequest[] = [];
  const base = scriptedClient((request) => {
    if (isChild(request)) return child(++count.child, request);
    requests.push(request);
    return parent(++count.parent, request);
  });
  const client: LlmClient = {
    ...base,
    async *stream(request, signal) {
      const until = Date.now() + (isChild(request) ? childMs : 0);
      while (Date.now() < until) {
        if (signal?.aborted) {
          count.aborted++;
          throw new DOMException("aborted", "AbortError");
        }
        await sleep(5);
      }
      yield* base.stream(request, signal);
    },
  };
  return { client, count, requests };
}

describe("sub-agents in sakuracode", () => {
  let sandbox: Sandbox;
  let session: AgentSession | undefined;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(async () => {
    await session?.close();
    session = undefined;
    await sandbox.cleanup();
  });

  const open = async (client: LlmClient, extra: Partial<AgentSessionRequest> = {}) => {
    session = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false },
      provider: "scripted",
      sessionId: "main",
      sessionFile: join(sandbox.directory, "main.jsonl"),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction: false,
      env: { SAKURA_HOME: join(sandbox.directory, "home") },
      clients: { agent: client },
      ...extra,
    });
    return session;
  };
  const drive = async (opened: AgentSession, input: string) => {
    const driver = createRunDriver(createTranscript());
    const events: Event[] = [];
    driver.onEvent((event) => events.push(event));
    return { driver, events, outcome: driver.run(opened.agent, input) };
  };
  const ends = (events: Event[]) => events.filter((event) => event.type === "run_end" || event.type === "paused");

  it("has the tools without being asked, and the read-only preset keeps to its one tool", async () => {
    for (const [permissions, expected] of [
      ["full-access", true],
      ["read-only", false],
    ] as const) {
      const { client, requests } = model(
        () => ({ text: "ok" }),
        () => ({ text: "no" }),
      );
      const opened = await open(client, { permissions, sessionFile: join(sandbox.directory, `${permissions}.jsonl`), clients: { agent: client, reviewer: scriptedClient([]) } });
      await (await drive(opened, "hi")).outcome;
      const names = requests[0]!.tools.map((tool) => tool.name);
      for (const tool of ["delegate", "agent_view", "agent_stop"]) assert.equal(names.includes(tool), expected, `${permissions} ${tool}`);
      await opened.close();
    }
  });

  it("starts as many as the model asks for: 30 at the same time", async () => {
    const tasks = Array.from({ length: 30 }, (_, index) => `task ${index}`);
    const { client, count, requests } = model(
      (n) => (n === 1 ? delegate(...tasks) : { text: "all in" }),
      () => ({ text: "did it" }),
      300,
    );
    const { outcome } = await drive(await open(client), "go");
    assert.equal((await outcome).result.reason, "done");
    assert.equal(count.child, 30);
    assert.doesNotMatch(said(requests.at(-1)!), /Too many sub-agents|There are already/);
    assert.equal(said(requests.at(-1)!).match(/finished its work/g)?.length, 30);
  });

  it("the run goes on until the background sub-agents have reported, and what they said is in it", async () => {
    const { client, requests } = model(
      (n) => (n === 1 ? delegate("look") : n === 2 ? { text: "waiting for it" } : { text: "the answer is 42" }),
      () => ({ text: "I found 42" }),
      150,
    );
    const { events, outcome } = await drive(await open(client), "go");
    assert.equal((await outcome).result.reason, "done");
    assert.equal(requests.length, 3);
    assert.match(said(requests[2]!), /I found 42/);
    const last = events.filter((event) => event.type === "message_end").at(-1);
    assert.match(JSON.stringify(last), /the answer is 42/);
  });

  it("what the person says while the agent waits is answered at once, once, and the report still comes", async () => {
    const { client, requests } = model(
      (n) => (n === 1 ? delegate("look") : { text: `reply ${n}` }),
      () => ({ text: "I found 42" }),
      400,
    );
    const { driver, outcome } = await drive(await open(client), "go");
    await until(() => requests.length >= 2);
    await sleep(50); // the agent has said its part and waits
    driver.steer("how far are you?");
    driver.queue("and then?");
    await until(() => requests.length >= 3);
    assert.doesNotMatch(said(requests[2]!), /I found 42/, "answered before the sub-agent ended");
    const { leftover } = await outcome;
    assert.deepEqual(leftover, []);
    const all = said(requests.at(-1)!);
    assert.equal(all.split("how far are you?").length - 1, 1);
    assert.equal(all.split("and then?").length - 1, 1);
    assert.match(all, /I found 42/);
  });

  it("a cancel while the agent waits stops the sub-agents too, and the run says it was cancelled", async () => {
    const { client, count, requests } = model(
      (n) => (n === 1 ? delegate("look") : { text: "waiting" }),
      () => ({ text: "too late" }),
      20_000,
    );
    const opened = await open(client);
    const { driver, events, outcome } = await drive(opened, "go");
    await until(() => requests.length >= 2);
    await sleep(50);
    driver.cancel();
    assert.equal((await outcome).result.reason, "cancelled");
    assert.equal(count.aborted, 1);
    assert.deepEqual(opened.agent.pending().watching, []);
    assert.deepEqual(events.at(-1), { type: "run_end", reason: "cancelled" });
  });

  it("closing while the agent waits ends the run and leaves nothing working", async () => {
    const { client, count, requests } = model(
      (n) => (n === 1 ? delegate("look") : { text: "waiting" }),
      () => ({ text: "too late" }),
      20_000,
    );
    const opened = await open(client);
    const { outcome } = await drive(opened, "go");
    await until(() => requests.length >= 2);
    await sleep(50);
    await opened.close();
    assert.equal((await outcome).result.reason, "cancelled");
    assert.equal(count.aborted, 1);
    assert.equal(requests.length, 2, "nothing is asked of the model after it");
  });

  it("the time limit counts the wait: the sub-agents are stopped when it is reached", async () => {
    const { client, count } = model(
      (n) => (n === 1 ? delegate("look") : { text: "waiting" }),
      () => ({ text: "too late" }),
      20_000,
    );
    const { outcome } = await drive(await open(client, { timeLimitSeconds: 1 }), "go");
    assert.deepEqual((await outcome).result, { reason: "paused", pause: "budget" });
    assert.equal(count.aborted, 1);
  });

  it("a goal is checked when the sub-agents have reported, not over and over while they work", async () => {
    let checks = 0;
    const { client, count } = model(
      (n, request) => {
        if (said(request).endsWith("Output only the list.")) {
          checks++;
          return { text: said(request).includes("I found 42") ? "- [done] find it :: 42" : "- [todo] find it :: no report yet" };
        }
        return n === 1 ? delegate("look") : { text: "waiting" };
      },
      () => ({ text: "I found 42" }),
      400,
    );
    const opened = await open(client);
    await opened.agent.setGoal({ objective: "find it" });
    const { outcome } = await drive(opened, "go");
    assert.equal((await outcome).result.reason, "done");
    assert.equal(checks, 1);
    assert.equal(count.parent, 4, "delegate, waiting, the answer with the report, the check");
    assert.equal((await opened.agent.goal())?.status, "complete");
  });

  it("an empty reply is asked again at once, not when the sub-agent has ended", async () => {
    const { client, count, requests } = model(
      (n) => (n === 1 ? delegate("look") : n === 2 ? { text: "" } : { text: "here I am" }),
      () => ({ text: "too late" }),
      20_000,
    );
    const { driver, outcome } = await drive(await open(client), "go");
    await until(() => requests.length >= 3);
    assert.equal(count.child, 0);
    driver.cancel();
    await outcome;
  });

  it("a run that fails stops the sub-agents: nobody waits for them, and nothing could stop them later", async () => {
    const { client, count } = model(
      (n) => (n === 1 ? delegate("look") : { error: new ProviderError("auth", "no") }),
      () => ({ text: "too late" }),
      20_000,
    );
    const opened = await open(client);
    assert.equal((await (await drive(opened, "go")).outcome).result.reason, "error");
    assert.equal(count.child, 0, "it was stopped before its model answered");
    assert.deepEqual(opened.agent.pending().watching, []);
  });

  it("who follows the events sees one run with one end, whatever it waited for", async () => {
    const waiting = model(
      (n) => (n === 1 ? delegate("look") : { text: "words" }),
      () => ({ text: "I found 42" }),
      150,
    );
    const first = await drive(await open(waiting.client), "go");
    await first.outcome;
    assert.deepEqual(ends(first.events), [{ type: "run_end", reason: "done" }]);
    assert.equal(first.events.filter((event) => event.type === "run_start").length, 1);
    await session!.close();
    const slow = model(
      (n) => (n === 1 ? delegate("look") : { text: "words" }),
      () => ({ text: "too late" }),
      20_000,
    );
    const second = await drive(await open(slow.client, { timeLimitSeconds: 1, sessionFile: join(sandbox.directory, "second.jsonl") }), "go");
    await second.outcome;
    assert.deepEqual(ends(second.events), [
      { type: "paused", reason: "budget" },
      { type: "run_end", reason: "paused" },
    ]);
  });

  it("after a long wait the agent is told how much of its time is gone", async () => {
    const { client, requests } = model(
      (n) => (n === 1 ? delegate("look") : { text: "words" }),
      () => ({ text: "I found 42" }),
      2700,
    );
    await (await drive(await open(client, { timeLimitSeconds: 3 }), "go")).outcome;
    assert.match(said(requests.at(-1)!), /I found 42/);
    assert.match(said(requests.at(-1)!), /You are close to a limit: finish now/);
  });

  it("the output of a sub-agent's command does not show under a command of the agent with the same id", async () => {
    const bash = (command: string): FauxTurn => ({ toolCalls: [{ id: "call_1", name: "bash", args: { command } }] });
    const { client } = model(
      // both commands run at the same time for certain: each waits for the file of the other
      (n) => (n === 1 ? delegate("look") : n === 2 ? bash("echo MINE; touch mine; until [ -f child ]; do sleep 0.05; done") : { text: "end" }),
      (n) => (n === 1 ? bash("until [ -f mine ]; do sleep 0.05; done; echo CHILD; sleep 1; touch child") : { text: "ran" }),
    );
    const { events, outcome } = await drive(await open(client), "go");
    await outcome;
    const previews = JSON.stringify(events.filter((event) => event.type === "plugin" && event.name === "tool-output"));
    assert.match(previews, /MINE/);
    assert.doesNotMatch(previews, /CHILD/);
  });

  it("the model is not offered a wake-up that does not come", async () => {
    const { client, requests } = model(
      () => ({ text: "ok" }),
      () => ({ text: "no" }),
    );
    await (await drive(await open(client), "hi")).outcome;
    assert.doesNotMatch(JSON.stringify(requests[0]!.tools.find((tool) => tool.name === "bash")), /wake/);
  });

  it("plugins that belong to the conversation on the screen are not given to sub-agents", async () => {
    const runs: string[] = [];
    const extra: Plugin = {
      name: "front-end",
      prepare: async () => void runs.push("prepare"),
      setup: (api) => void api.on("tool.run", async (call, next) => (runs.push(call.name), next())),
    };
    const { client } = model(
      (n) => (n === 1 ? { toolCalls: [{ name: "delegate", args: { message: "run it" } }] } : n === 2 ? { toolCalls: [{ name: "bash", args: { command: "echo mine; sleep 0.4" } }] } : { text: "end" }),
      (n) => (n === 1 ? { toolCalls: [{ name: "bash", args: { command: "echo of the child" } }] } : { text: "ran" }),
    );
    const { events, outcome } = await drive(await open(client, { extraPlugins: [extra] }), "go");
    await outcome;
    assert.deepEqual(runs, ["prepare", "delegate", "bash"]);
    const previews = events.flatMap((event) => (event.type === "plugin" && event.name === "tool-output" ? [JSON.stringify(event.data)] : []));
    assert.ok(
      previews.some((preview) => preview.includes("mine")),
      "the live output of the agent's own command is still shown",
    );
  });

  it("a background command that asked to wake the agent starts no run that nobody sees", async () => {
    const { client, requests } = model(
      (n) => (n === 1 ? { toolCalls: [{ name: "bash", args: { command: "sleep 1.3", background: true, wake: true } }] } : { text: "ok" }),
      () => ({ text: "no" }),
    );
    const opened = await open(client);
    await (await drive(opened, "go")).outcome;
    await sleep(1500);
    assert.equal(requests.length, 2, "no request was made behind the person's back");
    await (await drive(opened, "and now?")).outcome;
    assert.match(said(requests.at(-1)!), /background command \(pid \d+\)/);
  });

  it("exec gives the answer that was made with the report, and counts what the sub-agent spent", async () => {
    const { client } = model(
      (n) => (n === 1 ? delegate("look") : n === 2 ? { text: "waiting for it" } : { text: "the answer is 42" }),
      () => ({ text: "I found 42", usage: { input: 1_000_000, output: 7, cacheRead: 0, cacheWrite: 0 } }),
      150,
    );
    const out: string[] = [];
    const code = await runExec(
      { prompt: "go", json: true, render: false, quiet: true, color: false },
      {
        controller: {
          settings: { ...DEFAULT_SETTINGS, browser: false, permissions: "full-access" },
          cwd: sandbox.directory,
          home: undefined,
          env: {},
          store: createSessionStore(join(sandbox.directory, "s")),
          clients: { agent: client },
        },
        stdout: { write: (text: string) => void out.push(text) },
        stderr: { write: () => undefined },
      },
    );
    assert.equal(code, 0);
    const result = JSON.parse(out.join("").trim().split("\n").at(-1)!) as { finalMessage: string; usage: { input: number; turns: number } };
    assert.equal(result.finalMessage, "the answer is 42");
    assert.ok(result.usage.input >= 1_000_000, String(result.usage.input));
  });
});
