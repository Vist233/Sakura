// Redaction switched in the middle of a conversation, as the owner set it (2026-12-25): what was sent hidden stays exactly as it was sent, so the
// provider's cache still fits; switched off, only new text goes out as it is; switched on, everything is hidden.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createLogger } from "../src/acp/log.ts";
import { createSessions } from "../src/acp/sessions.ts";
import { openAgentSession } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { createController } from "../src/session-controller.ts";
import { createSessionStore } from "../src/session-store.ts";
import { createTranscript } from "../src/transcript.ts";
import { makeSandbox } from "./support/harness.ts";
import type { Sandbox } from "./support/harness.ts";
import { scriptedClient } from "./support/scripted-client.ts";
import type { Script, ScriptedClient } from "./support/scripted-client.ts";

const NAME = ["PASS", "WORD"].join("");
const FIRST = ["Zq7vB2", "mK9xTr"].join("");
const SECOND = ["Hw4nC8", "pL3yUe"].join("");
const SIMPLE = ["mon", "key"].join("");
const HIDDEN = /\{\{[A-Z0-9_]+_[0-9a-f]{8}\}\}/;

describe("redaction switched in the middle of a conversation", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  async function start(script: Script, redaction: boolean, reviewer?: ScriptedClient, openSession = openAgentSession) {
    const client = scriptedClient(script);
    const controller = createController({
      settings: { ...DEFAULT_SETTINGS, permissions: "full-access", redaction, memory: false, skills: false, browser: false },
      home: undefined,
      env: {},
      cwd: sandbox.directory,
      store: createSessionStore(join(sandbox.directory, "sessions")),
      transcript: createTranscript(),
      surface: { changed() {}, pickSession: async () => undefined, prefill() {}, exit() {}, clearScreen() {} },
      openSession,
      clients: { agent: client, ...(reviewer ? { reviewer } : {}) },
    });
    await controller.start({});
    const sent = (index: number) => client.requests[index]!;
    return {
      controller,
      requests: client.requests,
      sent,
      /** The words of a request, message by message. */
      texts: (index: number) => sent(index).messages.map((message) => JSON.stringify(message.content)),
      /** The later request begins with everything of the earlier one. */
      sameBeginning(earlier: number, later: number) {
        const before = sent(earlier);
        const after = sent(later);
        assert.equal(after.system, before.system, "the system prompt");
        assert.deepEqual(after.tools, before.tools, "the tools");
        assert.deepEqual(this.texts(later).slice(0, before.messages.length), this.texts(earlier), "the messages");
      },
    };
  }

  it("off: what was hidden stays hidden and the same; new text goes out as it is", async () => {
    const r = await start([{ text: "one" }, { text: "two" }], true);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    assert.match(r.texts(0).join(), HIDDEN);
    await r.controller.submit("/redaction off");
    await r.controller.submit(`DB_${NAME}=${SECOND}`);
    const all = r.texts(1).join();
    assert.ok(!all.includes(FIRST), "the old secret does not go out now");
    assert.ok(all.includes(SECOND), "the new text is not touched");
    r.sameBeginning(0, 1);
    await r.controller.close();
  });

  it("off: a placeholder the model still sees works in a command, and that command stays as the model wrote it", async () => {
    let placeholder = "";
    const r = await start((request, index) => {
      if (index !== 1) return { text: "done" };
      placeholder = HIDDEN.exec(JSON.stringify(request.messages))?.[0] ?? "NONE";
      return { toolCalls: [{ name: "bash", args: { command: `printf %s '${placeholder}' > got.txt` } }] };
    }, true);
    await r.controller.submit(`DB_${NAME}=${SIMPLE}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit("use it");
    assert.equal(await readFile(join(sandbox.directory, "got.txt"), "utf8"), SIMPLE);
    assert.ok(r.texts(2).join().includes(placeholder));
    r.sameBeginning(1, 2);
    await r.controller.close();
  });

  it("on: everything is hidden, what went out before too", async () => {
    const r = await start([{ text: "one" }, { text: "two" }], false);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    assert.ok(r.texts(0).join().includes(FIRST));
    await r.controller.submit("/redaction on");
    await r.controller.submit(`DB_${NAME}=${SECOND}`);
    const all = r.texts(1).join();
    assert.ok(!all.includes(FIRST) && !all.includes(SECOND));
    await r.controller.close();
  });

  it("off and on again: what was said in between is hidden, what was hidden before is the same", async () => {
    const r = await start([{ text: "one" }, { text: "two" }, { text: "three" }], true);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit(`DB_${NAME}=${SECOND}`);
    await r.controller.submit("/redaction on");
    await r.controller.submit("go on");
    const all = r.texts(2).join();
    assert.ok(!all.includes(FIRST) && !all.includes(SECOND));
    r.sameBeginning(0, 2);
    await r.controller.close();
  });

  it("another permission or model: nothing sent before changes", async () => {
    const r = await start([{ text: "one" }, { text: "two" }, { text: "three" }], true);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    await r.controller.submit("/permissions auto");
    await r.controller.submit("go on");
    r.sameBeginning(0, 1);
    await r.controller.submit("/model deepseek");
    await r.controller.submit("and on");
    r.sameBeginning(1, 2);
    await r.controller.close();
  });

  it("off: the reviewer and the summary of a compaction, which get the old text inside a longer one, do not get the old secrets", async () => {
    const reviewer = scriptedClient(() => ({ text: '{"outcome":"allow","risk_level":"low","user_authorization":"high","rationale":"fine"}' }));
    const r = await start((_request, index) => (index === 1 ? { toolCalls: [{ name: "bash", args: { command: "node -e 1" } }] } : { text: `reply ${index} ${"word ".repeat(400)}` }), true, reviewer);
    await r.controller.submit(`ROOT_${NAME}=${SIMPLE}\nDB_${NAME}=${FIRST}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit("/permissions auto");
    await r.controller.submit("run it");
    await r.controller.submit("/compact");
    const seen = JSON.stringify([reviewer.requests, r.requests]);
    assert.ok(reviewer.requests.length > 0, "the reviewer was asked");
    assert.ok(r.requests.length > 3, "a summary was asked for");
    assert.ok(!seen.includes(FIRST) && !seen.includes(`=${SIMPLE}`));
    await r.controller.close();
  });

  it("another conversation and back: the first one goes on as it was", async () => {
    const r = await start([{ text: "one" }, { text: "two" }, { text: "three" }], true);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    const id = r.controller.current()!.sessionId;
    await r.controller.submit("/redaction off");
    await r.controller.submit("/new");
    await r.controller.submit("hello");
    await r.controller.submit(`/resume ${id}`);
    assert.equal(r.controller.current()!.sessionId, id);
    await r.controller.submit("go on");
    r.sameBeginning(0, 2);
    await r.controller.close();
  });

  it("off: a text that went out bare stays so, also when the model names its secret beside an old one, until redaction is on again", async () => {
    const r = await start((request, index) => ({ text: index === 1 ? `A_${NAME}=${HIDDEN.exec(JSON.stringify(request.messages))![0]}\nB_${NAME}=${SECOND}` : "ok" }), true);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit(`DB_${NAME}=${SECOND}`);
    await r.controller.submit("go on");
    r.sameBeginning(1, 2);
    assert.ok(r.texts(2).at(-2)!.includes(SECOND), "the new secret in the reply of the model is not hidden either");
    await r.controller.submit("/redaction on");
    await r.controller.submit("and on");
    assert.ok(!r.texts(3).join().includes(SECOND));
    await r.controller.close();
  });

  it("off: a line that was typed stays as it went out when the model uses the same command", async () => {
    const r = await start((request, index) => ({ text: index === 1 ? `curl -u admin:${HIDDEN.exec(JSON.stringify(request.messages))![0]} host` : "ok" }), true);
    await r.controller.submit(`DB_${NAME}=${SIMPLE}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit(`I ran curl -u admin:${SIMPLE} host`);
    await r.controller.submit("go on");
    r.sameBeginning(1, 2);
    await r.controller.close();
  });

  it("on that fails, or that nothing was sent with: the conversation goes on as if it had not been asked for", async () => {
    let broken = false;
    const r = await start([{ text: "one" }, { text: "two" }, { text: "three" }], false, undefined, (request) => {
      if (!broken || !request.redaction) return openAgentSession(request);
      broken = false;
      return openAgentSession({ ...request, makeEnvironment: () => Promise.reject(new Error("no such host")) });
    });
    await r.controller.submit("hello");
    broken = true;
    await r.controller.submit("/redaction on");
    assert.equal(r.controller.statusInfo().redaction, false);
    await r.controller.submit("again");
    r.sameBeginning(0, 1);
    await r.controller.submit("/redaction on");
    await r.controller.submit("/redaction off");
    await r.controller.submit("once more");
    r.sameBeginning(1, 2);
    await r.controller.close();
  });

  for (const fails of [true, false]) {
    it(`on again that ${fails ? "fails" : "is taken back before anything is sent"}: what went out bare meanwhile stays as it was sent`, async () => {
      let broken = false;
      const r = await start([{ text: "one" }, { text: "two" }, { text: "three" }], true, undefined, (request) => {
        if (!broken || !request.redaction) return openAgentSession(request);
        broken = false;
        return openAgentSession({ ...request, makeEnvironment: () => Promise.reject(new Error("no such host")) });
      });
      await r.controller.submit(`DB_${NAME}=${FIRST}`);
      await r.controller.submit("/redaction off");
      await r.controller.submit(`DB_${NAME}=${SECOND}`);
      broken = fails;
      await r.controller.submit("/redaction on");
      if (!fails) await r.controller.submit("/redaction off");
      assert.equal(r.controller.statusInfo().redaction, false);
      await r.controller.submit("go on");
      r.sameBeginning(1, 2);
      await r.controller.close();
    });
  }

  it("off and on again with nothing sent between: nothing changes", async () => {
    const r = await start([{ text: "one" }, { text: "two" }, { text: "three" }], true);
    await r.controller.submit(`the value is ${FIRST}`);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    r.sameBeginning(0, 1);
    await r.controller.submit("/redaction off");
    await r.controller.submit("/redaction on");
    await r.controller.submit("go on");
    r.sameBeginning(1, 2);
    await r.controller.close();
  });

  for (const before of [false, true]) {
    it(`on, ${before ? "again" : "for the first time"}: a secret is hidden also in a text that came before the one that names it`, async () => {
      const r = await start([{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four" }], before);
      await r.controller.submit("hello");
      if (before) await r.controller.submit("/redaction off");
      await r.controller.submit(`the value is ${FIRST}`);
      await r.controller.submit(`DB_${NAME}=${FIRST}`);
      assert.ok(r.texts(2).join().includes(FIRST));
      await r.controller.submit("/redaction on");
      await r.controller.submit("go on");
      assert.ok(!r.texts(3).join().includes(FIRST));
      await r.controller.close();
    });
  }

  it("off: a message stays as it went out when the model writes exactly the same text, until redaction is on again", async () => {
    const r = await start((request, index) => ({ text: index === 1 ? `echo -u admin:${HIDDEN.exec(JSON.stringify(request.messages))![0]}` : "ok" }), true);
    await r.controller.submit(`DB_${NAME}=${SIMPLE}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit(`echo -u admin:${SIMPLE}`);
    await r.controller.submit("go on");
    r.sameBeginning(1, 2);
    await r.controller.submit("/redaction on");
    await r.controller.submit("and on");
    assert.ok(!r.texts(3).join().includes(`admin:${SIMPLE}`));
    await r.controller.close();
  });

  it("off, then a fork: the copy does not send the old secrets either", async () => {
    const r = await start([{ text: "one" }, { text: "two" }], true);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit("/fork");
    await r.controller.submit("go on");
    r.sameBeginning(0, 1);
    await r.controller.close();
  });

  it("an editor (ACP): another mode or model changes nothing that was sent", async () => {
    const client = scriptedClient([{ text: "one" }, { text: "two" }]);
    const sessions = createSessions({
      settings: { ...DEFAULT_SETTINGS, redaction: true, memory: false, skills: false, browser: false },
      store: createSessionStore(join(sandbox.directory, "acp")),
      env: {},
      permissions: "auto",
      log: createLogger(() => undefined, "off"),
      clients: { agent: client },
      open: openAgentSession,
    });
    const id = await sessions.create(sandbox.directory);
    await sessions.run(id, `DB_${NAME}=${FIRST}`, async () => undefined);
    await sessions.setConfig(id, "mode", "full-access");
    assert.equal(sessions.mode(id), "full-access");
    await sessions.run(id, "go on", async () => undefined);
    assert.match(JSON.stringify(client.requests[0]!.messages), HIDDEN);
    assert.deepEqual(client.requests[1]!.messages[0]!.content, client.requests[0]!.messages[0]!.content);
    await sessions.closeAll();
  });

  it("a new conversation with redaction off knows nothing of the one before", async () => {
    const r = await start([{ text: "one" }, { text: "two" }], true);
    await r.controller.submit(`DB_${NAME}=${FIRST}`);
    await r.controller.submit("/redaction off");
    await r.controller.submit("/new");
    await r.controller.submit("hello");
    assert.doesNotMatch(r.sent(1).system, /<redaction>/);
    await r.controller.close();
  });
});
