import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createController } from "../src/session-controller.ts";
import type { Controller, ControllerDeps, Option, Surface } from "../src/session-controller.ts";
import { openAgentSession } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import type { Settings } from "../src/config.ts";
import { createSessionStore } from "../src/session-store.ts";
import type { SessionMeta, SessionStore } from "../src/session-store.ts";
import { createTranscript } from "../src/transcript.ts";
import type { Block, Transcript } from "../src/transcript.ts";
import { scriptedClient } from "./support/scripted-client.ts";
import type { Script } from "./support/scripted-client.ts";
import { makeSandbox } from "./support/harness.ts";
import type { Sandbox } from "./support/harness.ts";

interface Rig {
  controller: Controller;
  transcript: Transcript;
  store: SessionStore;
  prefilled: string[];
  picks: SessionMeta[][];
  /** What every list showed, with the row that was current marked. */
  lists: string[][];
  exited: boolean[];
  clears: number[];
  texts(): string[];
}

async function rig(
  sandbox: Sandbox,
  script: Script,
  options: {
    settings?: Partial<Settings>;
    openSession?: ControllerDeps["openSession"];
    onChanged?: () => void;
    images?: string[];
    autostart?: boolean;
    client?: ReturnType<typeof scriptedClient>;
    pick?: (list: SessionMeta[]) => SessionMeta | undefined;
    /** The name of the row that is taken in a list; undefined = Esc. Without this the surface has no lists. */
    choose?: (title: string) => string | undefined | Promise<string | undefined>;
    env?: Record<string, string>;
    shell?: (command: string) => Promise<{ output: string; exitCode: number | null; timedOut: boolean }>;
  } = {},
): Promise<Rig> {
  const transcript = createTranscript();
  const store = createSessionStore(join(sandbox.directory, "sessions"));
  const prefilled: string[] = [];
  const picks: SessionMeta[][] = [];
  const lists: string[][] = [];
  const exited: boolean[] = [];
  const clears: number[] = [];
  const surface: Surface = {
    changed: () => options.onChanged?.(),
    async pickSession(list) {
      picks.push(list);
      return options.pick?.(list);
    },
    ...(options.choose
      ? {
          async choose(title: string, rows: readonly Option[], current: number) {
            lists.push(rows.map((row, index) => `${index === current ? "> " : ""}${row.name}: ${row.note ?? ""}`));
            const wanted = await options.choose!(title);
            const index = rows.findIndex((row) => row.name === wanted);
            return index < 0 ? undefined : index;
          },
        }
      : {}),
    clearScreen: () => void clears.push(1),
    prefill: (text) => void prefilled.push(text),
    exit: () => void exited.push(true),
  };
  const client = options.client ?? scriptedClient(script);
  const controller = createController({
    settings: { ...DEFAULT_SETTINGS, skills: false, memory: false, browser: false, permissions: "full-access", ...options.settings }, // the optional browser package may or may not be installed here
    cwd: sandbox.directory,
    home: undefined,
    env: options.env ?? {}, // the memory and the skills of the real home must not reach a test
    store,
    transcript,
    surface,
    clients: { agent: client },
    ...(options.openSession ? { openSession: options.openSession } : {}),
    ...(options.images ? { images: options.images } : {}),
    ...(options.shell ? { runShell: options.shell } : {}),
  });
  if (options.autostart !== false) await controller.start();
  const texts = () =>
    transcript
      .blocks()
      .map((block: Block) =>
        block.kind === "assistant"
          ? `A:${block.text}`
          : block.kind === "user"
            ? `U:${block.text}`
            : block.kind === "notice"
              ? `N:${block.text}`
              : block.kind === "info"
                ? `I:${block.markdown}`
                : block.kind,
      );
  return { controller, transcript, store, prefilled, picks, lists, exited, clears, texts };
}

async function until(condition: () => boolean) {
  for (const end = Date.now() + 5_000; !condition(); ) {
    assert.ok(Date.now() < end, `never true: ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("session controller", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  it("runs a prompt, titles the session from it and remembers the context left", async () => {
    const r = await rig(sandbox, [{ text: "Hi there" }]);
    await r.controller.submit("say hi");
    assert.deepEqual(r.texts(), ["U:say hi", "A:Hi there"]);
    assert.equal(r.controller.currentMeta()?.title, "say hi");
    assert.ok((r.controller.statusInfo().contextLeftPercent ?? 0) > 90);
    await r.controller.close();
  });

  it("starts the agent in the launch directory without any restriction", async () => {
    const r = await rig(sandbox, [{ toolCalls: [{ name: "bash", args: { command: "pwd; ls /etc | head -1" } }] }, { text: "ok" }]);
    await r.controller.submit("where am i");
    const tool = r.transcript.blocks().find((block) => block.kind === "tool");
    assert.ok(tool?.kind === "tool" && tool.status === "ok");
    const realDirectory = (await import("node:fs")).realpathSync(sandbox.directory);
    assert.ok(tool.output[0] === realDirectory || tool.output[0] === sandbox.directory, String(tool.output[0]));
    assert.ok(tool.output.length >= 2, "a path outside the directory could be listed");
    await r.controller.close();
  });

  it("answers unknown commands and refuses commands that cannot run during a run", async () => {
    const r = await rig(sandbox, [{ toolCalls: [{ name: "bash", args: { command: "sleep 0.4" } }] }, { text: "slow" }]);
    await r.controller.submit("/nope");
    assert.match(r.texts().at(-1)!, /Unknown command \/nope/);
    const running = r.controller.submit("go");
    await r.controller.submit("/new"); // at once: the prompt is still being prepared, and its session must not be taken away
    assert.match(r.texts().at(-1)!, /cannot be used while the agent is working/);
    await running;
    await r.controller.close();
  });

  it("steers a running agent with Enter and queues with Tab", async () => {
    const r = await rig(sandbox, (_request, index) =>
      index === 0 ? { toolCalls: [{ name: "bash", args: { command: "sleep 0.4" } }] } : index === 1 ? { text: "steered reply" } : { text: "queued reply" },
    );
    const running = r.controller.submit("start");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await r.controller.submit("change course", "steer");
    await r.controller.submit("and then this", "queue");
    assert.equal(r.controller.statusInfo().queued, 2);
    await running;
    const texts = r.texts();
    assert.ok(texts.includes("U:change course") && texts.includes("U:and then this"), texts.join("|"));
    assert.ok(texts.indexOf("A:steered reply") < texts.indexOf("A:queued reply"));
    assert.equal(r.controller.statusInfo().queued, 0);
    await r.controller.close();
  });

  it("a message that arrives as the run ends goes on as the same work: the working time goes on", async () => {
    const r = await rig(sandbox, (_request, index) => (index === 0 ? { toolCalls: [{ name: "bash", args: { command: "sleep 0.3" } }] } : { text: `reply ${index}` }));
    const atStart: number[] = [];
    r.controller.driver.onEvent((event) => {
      if (event.type === "run_start") atStart.push(r.controller.workedMs());
      if (event.type === "run_end" && atStart.length === 1) r.controller.driver.steer("one more thing");
    });
    await r.controller.submit("start");
    assert.equal(atStart.length, 2, r.texts().join("|"));
    assert.ok(atStart[1]! >= 290, `the second run began at ${atStart[1]} ms`);
    await r.controller.submit("a new prompt");
    assert.ok(atStart[2]! < 290, `a new prompt is new work, and began at ${atStart[2]} ms`);
    await r.controller.close();
  });

  it("cancels a run", async () => {
    const r = await rig(sandbox, [{ hang: true }]);
    const running = r.controller.submit("wait");
    await new Promise((resolve) => setTimeout(resolve, 60));
    r.controller.cancel();
    await running;
    assert.ok(r.texts().includes("N:Run cancelled."));
    assert.equal(r.controller.driver.working, false);
    await r.controller.close();
  });

  it("after a cancel the kernel's interrupted marker is kept for the model but not shown, and the next prompt works", async () => {
    const client = scriptedClient((_request, index) => (index === 0 ? { hang: true } : { text: "fresh answer" }));
    const r = await rig(sandbox, [], { client });
    const running = r.controller.submit("write a long essay");
    await new Promise((resolve) => setTimeout(resolve, 60));
    r.controller.cancel();
    await running;
    await r.controller.submit("what is 2+2");
    assert.ok(JSON.stringify(client.requests.at(-1)!.messages).includes("interrupted this request"));
    assert.ok(!r.texts().some((text) => text.includes("interrupted this request")), r.texts().join("|"));
    assert.ok(r.texts().includes("N:Run cancelled.") && r.texts().includes("A:fresh answer"));
    await r.controller.close();
  });

  it("/status reports the session, model, permissions and usage", async () => {
    const r = await rig(sandbox, [{ text: "hello" }]);
    await r.controller.submit("hi");
    await r.controller.submit("/status");
    const info = r.texts().at(-1)!;
    for (const part of ["I:", "scripted", "full-access", "not restricted", "1 replies"]) assert.ok(info.includes(part), part);
    await r.controller.close();
  });

  it("/compact reports when there is nothing to summarise", async () => {
    const r = await rig(sandbox, []);
    await r.controller.submit("/compact");
    assert.ok(r.texts().some((text) => text.startsWith("N:Nothing worth summarising")));
    await r.controller.close();
  });

  it("/compact summarises a conversation", async () => {
    const r = await rig(sandbox, (request, index) =>
      request.system.includes("summar") || JSON.stringify(request.messages).includes("<conversation>") ? { text: "SUMMARY" } : { text: `reply ${index}` },
    );
    await r.controller.submit("first question");
    await r.controller.submit("second question");
    await r.controller.submit("/compact");
    assert.ok(
      r.transcript.blocks().some((block) => block.kind === "compaction"),
      r.texts().join("|"),
    );
    await r.controller.close();
  });

  const summarising = (request: { system: string; messages: unknown }, index: number) =>
    request.system.includes("summar") || JSON.stringify(request.messages).includes("<conversation>") ? { text: "SUMMARY" } : { text: `reply ${index}` };

  it("compactIdle leaves a small context alone", async () => {
    const r = await rig(sandbox, summarising);
    await r.controller.submit("hello");
    assert.equal(await r.controller.compactIdle(20_000, 5), false);
    assert.ok(!r.transcript.blocks().some((block) => block.kind === "compaction"));
    await r.controller.close();
  });

  it("compactIdle compacts a large context and says so in one dim line instead of the compaction block", async () => {
    const r = await rig(sandbox, summarising);
    await r.controller.submit(`first ${"word ".repeat(3000)}`);
    await r.controller.submit(`second ${"word ".repeat(3000)}`);
    assert.equal(await r.controller.compactIdle(1000, 5), true);
    assert.ok(!r.transcript.blocks().some((block) => block.kind === "compaction"), "no separate compaction block");
    assert.ok(
      r.texts().some((text) => /^N:compacted after 5 min idle, \d+k? to \d+k? tokens$/.test(text)),
      r.texts().join("|"),
    );
    await r.controller.close();
  });

  it("compactIdle does not run while a run is going", async () => {
    const r = await rig(sandbox, [{ hang: true }]);
    const running = r.controller.submit("long thing");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await r.controller.compactIdle(1000, 5), false);
    r.controller.cancel();
    await running;
    await r.controller.close();
  });

  it("cancels idle compaction and accepts the next prompt", async () => {
    let entered!: () => void;
    const summarizing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const r = await rig(sandbox, (_request, index) => {
      if (index === 2) {
        entered();
        return { hang: true };
      }
      return { text: "continued" };
    });
    try {
      await r.controller.submit(`first ${"word ".repeat(3000)}`);
      await r.controller.submit(`second ${"word ".repeat(3000)}`);
      const compacting = r.controller.compactIdle(1000, 5);
      await summarizing;
      r.controller.cancel();
      assert.equal(await compacting, false);
      await r.controller.submit("continue after cancellation");
      assert.equal(r.controller.driver.working, false);
      assert.ok(r.texts().includes("A:continued"));
      assert.ok(!r.texts().some((text) => text.startsWith("N:compacted after")));
    } finally {
      await r.controller.close();
    }
  });

  it("abandons an idle compaction if a prompt starts while context is being measured", async (context) => {
    let entered!: () => void;
    const requested = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const r = await rig(sandbox, () => {
      entered();
      return { hang: true };
    });
    const agent = r.controller.current()!.agent;
    const original = agent.context.bind(agent);
    let measured!: () => void;
    const measuring = new Promise<void>((resolve) => {
      measured = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    context.mock.method(agent, "context", async () => {
      if (!first) return original();
      first = false;
      measured();
      await held;
      return { ...(await original()), tokens: 5000 };
    });
    const compacting = r.controller.compactIdle(1000, 5);
    await measuring;
    const prompt = r.controller.submit("a new prompt");
    await requested;
    release();
    try {
      assert.equal(await compacting, false);
      assert.equal(r.controller.driver.working, true);
    } finally {
      r.controller.cancel();
      await prompt;
      await r.controller.close();
    }
  });

  it("/new starts another session and discards an empty one", async () => {
    const r = await rig(sandbox, [{ text: "a" }]);
    const first = r.controller.currentMeta()!;
    await r.controller.submit("/new");
    assert.equal(await r.store.get(first.id), undefined, "the empty first session is removed");
    await r.controller.submit("hello");
    const second = r.controller.currentMeta()!;
    await r.controller.submit("/new");
    assert.notEqual(r.controller.currentMeta()?.id, second.id);
    assert.ok(await r.store.get(second.id), "a session with a prompt is kept");
    await r.controller.close();
  });

  it("/resume continues an earlier session and shows what was said", async () => {
    const r = await rig(sandbox, [{ text: "one" }, { text: "two" }]);
    await r.controller.submit("first topic");
    const earlier = r.controller.currentMeta()!;
    await r.controller.submit("/new");
    await r.controller.submit("second topic");
    await r.controller.submit(`/resume ${earlier.id.slice(0, 8)}`);
    assert.equal(r.controller.currentMeta()?.id, earlier.id);
    assert.ok(r.texts().includes("U:first topic"), r.texts().join("|"));
    assert.ok(r.texts().some((text) => text.startsWith("N:Resumed first topic")));
    await r.controller.close();
  });

  it("/resume without an argument lets the surface pick", async () => {
    let chosen: SessionMeta | undefined;
    const r = await rig(sandbox, [{ text: "one" }], { pick: (list) => (chosen = list[0]) });
    await r.controller.submit("topic a");
    const a = r.controller.currentMeta()!;
    await r.controller.submit("/new");
    await r.controller.submit("/resume");
    assert.equal(r.picks.length, 1);
    assert.equal(chosen?.id, a.id);
    assert.equal(r.controller.currentMeta()?.id, a.id);
    await r.controller.close();
  });

  it("/fork copies the conversation into a new session and leaves the original alone", async () => {
    const r = await rig(sandbox, [{ text: "one" }, { text: "two" }]);
    await r.controller.submit("topic");
    const original = r.controller.currentMeta()!;
    await r.controller.submit("/fork");
    const child = r.controller.currentMeta()!;
    assert.notEqual(child.id, original.id);
    assert.equal(child.parentId, original.id);
    assert.equal(child.title, "fork: topic");
    await r.controller.submit("only in the fork");
    await r.controller.close();
    const entries = await (await import("node:fs/promises")).readFile(r.store.sessionFile(original.id), "utf8");
    assert.ok(!entries.includes("only in the fork"));
  });

  it("/undo goes back to before the last message and puts it in the prompt", async () => {
    const r = await rig(sandbox, [{ text: "one" }, { text: "two" }, { text: "three" }]);
    await r.controller.submit("keep this");
    await r.controller.submit("take this back");
    await r.controller.submit("/undo");
    assert.deepEqual(r.prefilled, ["take this back"]);
    const messages = JSON.stringify(await r.controller.current()!.agent.log.project());
    assert.ok(messages.includes("keep this") && !messages.includes("take this back"));
    await r.controller.close();
  });

  it("repeated /undo follows the active branch and keeps discarded messages out of the next request", async () => {
    const seen: string[] = [];
    const r = await rig(sandbox, (request) => {
      seen.push(JSON.stringify(request.messages));
      return { text: "reply" };
    });
    try {
      await r.controller.submit("discarded first");
      await r.controller.submit("discarded second");
      await r.controller.submit("/undo");
      await r.controller.submit("/undo");
      await r.controller.submit("/undo");
      assert.deepEqual(r.prefilled, ["discarded second", "discarded first"]);
      await r.controller.submit("replacement branch");
      assert.match(seen.at(-1)!, /replacement branch/);
      assert.doesNotMatch(seen.at(-1)!, /discarded first|discarded second/);
    } finally {
      await r.controller.close();
    }
  });

  /** A model that works on the goal once and then reports the goal check as done. */
  const goalScript =
    (seen: string[] = []) =>
    (request: { messages: Array<{ role: string; content: unknown }> }) => {
      const last = JSON.stringify(request.messages.filter((message) => message.role === "user").at(-1)?.content);
      if (last.includes("You are about to stop")) return { text: "- [done] ship the feature :: shipped" };
      seen.push(last);
      return { text: "on it" };
    };

  it("/goal starts a run with the objective as the prompt", async () => {
    const seen: string[] = [];
    const r = await rig(sandbox, goalScript(seen));
    await r.controller.submit("/goal ship the feature");
    assert.ok(seen.length > 0, "the model was asked without any further message");
    assert.match(seen[0]!, /ship the feature/);
    assert.ok(r.transcript.blocks().some((block) => block.kind === "user" && block.text === "ship the feature"));
    assert.ok(r.transcript.blocks().some((block) => block.kind === "assistant" && block.text.includes("on it")));
    await r.controller.close();
  });

  it("/goal shows the goal (done after the run) and /goal clear ends it", async () => {
    const r = await rig(sandbox, goalScript());
    await r.controller.submit("/goal ship the feature");
    assert.equal((await r.controller.current()!.agent.goal())?.objective, "ship the feature");
    await r.controller.submit("/goal");
    assert.match(r.texts().at(-1)!, /Goal \(complete\): ship the feature/);
    await r.controller.submit("/goal clear");
    assert.equal((await r.controller.current()!.agent.goal())?.status, "complete");
    await r.controller.close();
  });

  it("/model, /permissions and /redaction reopen the session and keep the conversation", async () => {
    const r = await rig(sandbox, [{ text: "one" }, { text: "two" }]);
    await r.controller.submit("hello");
    await r.controller.submit("/redaction on");
    assert.equal(r.controller.statusInfo().redaction, true);
    await r.controller.submit("/permissions read-only");
    assert.equal(r.controller.statusInfo().permissions, "read-only");
    await r.controller.submit("/permissions bogus");
    assert.match(r.texts().at(-1)!, /Unknown preset "bogus"/);
    await r.controller.submit("/model deepseek");
    assert.equal(r.controller.statusInfo().provider, "deepseek");
    await r.controller.submit("again");
    assert.ok(r.texts().includes("U:hello") && r.texts().includes("U:again"));
    const messages = JSON.stringify(await r.controller.current()!.agent.log.project());
    assert.ok(messages.includes("hello") && messages.includes("again"));
    await r.controller.close();
  });

  it("keeps one browser keeper through /permissions and /model, and closes it when the controller closes", async () => {
    const keepers = new Set<unknown>();
    let closed = 0;
    const r = await rig(sandbox, [], {
      openSession: (request) => {
        keepers.add(request.browserKeeper);
        const keeper = request.browserKeeper!;
        keeper.current ??= { plugin: { name: "browser", setup() {} }, close: async () => void closed++ };
        return openAgentSession(request);
      },
    });
    await r.controller.submit("/permissions read-only");
    await r.controller.submit("/model deepseek");
    assert.equal(keepers.size, 1, "the same keeper for every reopen");
    assert.equal(closed, 0, "the browser stays open while the session is reopened");
    await r.controller.close();
    assert.equal(closed, 1);
  });

  it("closes the kept browser even when closing the session fails", async () => {
    let closed = 0;
    const r = await rig(sandbox, [], {
      openSession: async (request) => {
        request.browserKeeper!.current = { plugin: { name: "browser", setup() {} }, close: async () => void closed++ };
        const opened = await openAgentSession(request);
        return {
          ...opened,
          close: async () => {
            await opened.close();
            throw new Error("a plugin failed to close");
          },
        };
      },
    });
    await assert.rejects(r.controller.close(), /a plugin failed to close/);
    assert.equal(closed, 1);
  });

  it("changes thinking in the same conversation and restores it on resume unless startup overrides it", async () => {
    const providers = { scripted: { baseUrl: "https://example.test", model: "initial-model", keyEnv: "TEST_KEY", contextWindow: 100_000, compat: "commandcode-deepseek" } };
    const client = scriptedClient([{ text: "first" }, { text: "second" }]);
    const r = await rig(sandbox, [], {
      client,
      settings: { providers },
      openSession: (request) => (request.thinking === "high" ? Promise.reject(new Error("test reconfiguration failure")) : openAgentSession(request)),
    });
    try {
      await r.controller.submit("keep this history");
      await r.controller.submit("/thinking max");
      assert.equal(r.controller.current()?.thinking, "max");
      await r.controller.submit("/thinking high");
      assert.match(r.texts().at(-1)!, /Could not switch: test reconfiguration failure/);
      assert.equal(r.controller.current()?.thinking, "max");
      assert.equal(r.controller.currentMeta()?.thinking, "max");
      await r.controller.submit("continue");
      assert.equal(client.requests.at(-1)?.thinking, "max");
      assert.match(JSON.stringify(client.requests.at(-1)?.messages), /keep this history/);
      await r.controller.submit("/thinking nonsense");
      assert.match(r.texts().at(-1)!, /Supported/);
      assert.equal(r.controller.current()?.thinking, "max");
    } finally {
      await r.controller.close();
    }
    const saved = await r.store.find("last");
    assert.ok(saved);
    for (const [override, expected] of [
      [undefined, "max"],
      ["off", "off"],
      [undefined, "off"],
    ] as const) {
      const resumed = await rig(sandbox, [], { autostart: false, settings: { provider: "scripted", providers, thinking: override } });
      try {
        await resumed.controller.start({ resume: saved.id });
        assert.equal(resumed.controller.current()?.thinking, expected);
      } finally {
        await resumed.controller.close();
      }
    }
  });

  it("sends a slash-containing model id unchanged after switching through the command", async (context) => {
    const bodies: Array<{ model: string; messages: unknown[]; reasoning_effort: string; thinking: { type: string } }> = [];
    context.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const chunk = { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    const controller = createController({
      settings: {
        ...DEFAULT_SETTINGS,
        provider: "commandcode",
        permissions: "full-access",
        providers: { commandcode: { baseUrl: "https://example.test/v1", model: "deepseek/deepseek-v4.1-flash", keyEnv: "TEST_KEY", contextWindow: 100_000, compat: "commandcode-deepseek" } },
      },
      cwd: sandbox.directory,
      home: undefined,
      env: { TEST_KEY: "test-only", ANTHROPIC_API_KEY: "test-only" },
      store: createSessionStore(join(sandbox.directory, "sessions")),
      transcript: createTranscript(),
      surface: {
        changed() {},
        async pickSession() {
          return undefined;
        },
        clearScreen() {},
        prefill() {},
        exit() {},
      },
    });
    try {
      await controller.start();
      await controller.submit("remember this conversation");
      assert.equal(bodies.at(-1)?.reasoning_effort, "medium");
      for (const argument of ["commandcode deepseek/deepseek-v4.1-flash", "commandcode/deepseek/deepseek-v4.1-flash"]) {
        await controller.submit(`/model ${argument}`);
        await controller.submit("continue");
        assert.equal(bodies.at(-1)?.model, "deepseek/deepseek-v4.1-flash");
        assert.match(JSON.stringify(bodies.at(-1)?.messages), /remember this conversation/);
      }
      for (const level of ["off", "low", "medium", "high", "xhigh", "max"]) {
        await controller.submit(`/thinking ${level}`);
        await controller.submit("continue");
        assert.equal(bodies.at(-1)?.reasoning_effort, level);
        assert.equal(bodies.at(-1)?.thinking.type, level === "off" ? "disabled" : "enabled");
      }
      await controller.submit("/model anthropic");
      await controller.submit("continue without a thinking preset");
      assert.equal(controller.current()?.thinking, undefined);
      assert.equal(bodies.at(-1)?.reasoning_effort, undefined);
      await controller.submit("/thinking low");
      assert.equal(controller.current()?.thinking, undefined);
    } finally {
      await controller.close();
    }
  });

  it("!command runs a shell command for the user and shows the real exit code", async () => {
    const r = await rig(sandbox, [], { shell: async (command) => ({ output: `ran ${command}\n`, exitCode: 4, timedOut: false }) });
    await r.controller.submit("!make test");
    const block = r.transcript.blocks().at(-1)!;
    assert.deepEqual(block, { kind: "shell", command: "make test", output: ["ran make test"], hidden: 0, exitCode: 4 });
    await r.controller.close();
  });

  it("an @image in the prompt and --image files are attached to the message as images", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(sandbox.directory, "shot.png"), "not really a png");
    await writeFile(join(sandbox.directory, "first.jpg"), "not really a jpg");
    const client = scriptedClient([{ text: "red" }, { text: "again" }]);
    const r = await rig(sandbox, [], { client, images: [join(sandbox.directory, "first.jpg")] });
    await r.controller.submit("what is in @shot.png ?");
    const first = client.requests[0]!.messages.find((message) => message.role === "user")!;
    assert.deepEqual(
      first.content.filter((part) => part.type === "image").map((part) => (part.type === "image" ? [part.mediaType, part.ref.split("/").pop()] : [])),
      [
        ["image/jpeg", "first.jpg"],
        ["image/png", "shot.png"],
      ],
    );
    assert.ok(
      r.texts().some((text) => text.startsWith("U:what is in @shot.png ?") && text.includes("[image: shot.png]") && text.includes("[image: first.jpg]")),
      r.texts().join("|"),
    );
    await r.controller.submit("and a plain follow-up");
    const second = client.requests[1]!.messages.filter((message) => message.role === "user").at(-1)!;
    assert.equal(
      second.content.some((part) => part.type === "image"),
      false,
      "--image applies to the first prompt only",
    );
    await r.controller.close();
  });

  it("going to read-only and back gives the agent all its tools again (and the wake-up tool throughout)", async () => {
    const client = scriptedClient([{ text: "a" }, { text: "b" }]);
    const r = await rig(sandbox, [], { client });
    await r.controller.submit("/permissions read-only");
    await r.controller.submit("one");
    await r.controller.submit("/permissions full-access");
    await r.controller.submit("two");
    const toolNames = (index: number) =>
      client.requests[index]!.tools.map((tool) => tool.name)
        .sort()
        .join();
    // the wake-up tool only moves the session's own timer, so it is there in every mode
    assert.equal(toolNames(0), "read,schedule_wakeup");
    assert.equal(toolNames(1), "agent_stop,agent_view,bash,delegate,edit,read,schedule_wakeup,write");
    await r.controller.close();
  });

  it("/rename sets the title shown in the session list", async () => {
    const r = await rig(sandbox, []);
    await r.controller.submit("/rename Parser work");
    assert.equal(r.controller.currentMeta()?.title, "Parser work");
    await r.controller.close();
  });

  it("/diff shows tracked changes and untracked files", async () => {
    const { execSync } = await import("node:child_process");
    const { writeFile } = await import("node:fs/promises");
    execSync("git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init", { cwd: sandbox.directory });
    await writeFile(join(sandbox.directory, "new.txt"), "brand new\n");
    const r = await rig(sandbox, []);
    await r.controller.submit("/diff");
    assert.match(r.texts().at(-1)!, /\+brand new/);
    await r.controller.close();
  });

  describe("commands that open a list", () => {
    it("/redaction, /permissions and /thinking alone take the row that is chosen; Esc and the current row change nothing", async (t) => {
      let wanted: string | undefined = "on";
      const r = await rig(sandbox, [], { choose: () => wanted });
      t.after(() => r.controller.close());
      await r.controller.submit("/redaction");
      assert.equal(r.controller.statusInfo().redaction, true);
      assert.deepEqual(
        r.lists[0]!.map((row) => row.split(":")[0]),
        ["on", "> off"],
      );
      wanted = "strict";
      await r.controller.submit("/permissions");
      assert.equal(r.controller.statusInfo().permissions, "strict");
      assert.ok(r.lists[1]!.some((row) => row.startsWith("> full-access: ")));
      const opened = r.controller.current();
      for (const nothing of [undefined, "strict"]) {
        wanted = nothing;
        await r.controller.submit("/permissions");
      }
      wanted = undefined;
      await r.controller.submit("/redaction");
      assert.equal(r.controller.current(), opened, "the session was not opened again");
    });

    it("/model alone lists the providers; one without its key says which variable to set and changes nothing", async (t) => {
      let wanted = "anthropic";
      const r = await rig(sandbox, [], { choose: () => wanted, env: { DEEPSEEK_API_KEY: "test-only" }, settings: { provider: "deepseek" } });
      t.after(() => r.controller.close());
      await r.controller.submit("/model");
      assert.notEqual(r.controller.statusInfo().provider, "anthropic");
      assert.match(r.texts().at(-1)!, /ANTHROPIC_API_KEY/);
      assert.ok(r.lists[0]!.some((row) => /^anthropic: .*ANTHROPIC_API_KEY/.test(row)));
      assert.ok(r.lists[0]!.some((row) => /^> deepseek: /.test(row) && !row.includes("DEEPSEEK_API_KEY")));
      wanted = "deepseek";
      await r.controller.submit("/model");
      assert.equal(r.controller.statusInfo().provider, "deepseek");
    });

    describe("/mcp", () => {
      const mcpServers = {
        stub: { command: process.execPath, args: [new URL("./acp/support/mcp-stub.mjs", import.meta.url).pathname] },
        broken: { command: process.execPath, args: ["-e", "process.exit(3)"] },
      };

      it("a server shows its tools, a failed one its error and how it is started, and reconnecting starts them again", async (t) => {
        let wanted = "stub";
        const r = await rig(sandbox, [], { choose: () => wanted, settings: { mcpServers } });
        t.after(() => r.controller.close());
        await r.controller.submit("/mcp");
        assert.match(r.lists[0]![0]!, /stub: connected, 1 tool$/);
        assert.match(r.lists[0]![1]!, /broken: failed/);
        assert.match(r.texts().at(-1)!, /mcp__stub__/);
        wanted = "broken";
        await r.controller.submit("/mcp");
        assert.match(r.texts().at(-1)!, /process\.exit\(3\)/);
        const before = r.controller.current();
        wanted = "Reconnect all";
        await r.controller.submit("/mcp");
        assert.notEqual(r.controller.current(), before);
        assert.match(r.texts().at(-1)!, /1 of 2 MCP servers connected/);
      });

      it("reconnecting is refused while the agent works, also when the run began after the list was opened", async (t) => {
        let choose!: (name: string) => void;
        const client = scriptedClient([{ hang: true }]);
        const r = await rig(sandbox, [], { client, choose: () => new Promise<string>((resolve) => (choose = resolve)), settings: { mcpServers: { stub: mcpServers.stub } } });
        t.after(() => r.controller.close());
        const listed = r.controller.submit("/mcp");
        await until(() => r.lists.length > 0);
        const before = r.controller.current();
        const running = r.controller.submit("go");
        await until(() => r.controller.driver.working);
        choose("Reconnect all");
        await listed;
        assert.equal(r.controller.current(), before);
        assert.ok(r.texts().some((text) => /working/.test(text)));
        r.controller.cancel();
        await running;
      });
    });
  });

  it("/exit asks the surface to leave; /diff and /mcp work", async () => {
    const r = await rig(sandbox, [], { shell: async () => ({ output: "diff --git a b\n", exitCode: 0, timedOut: false }) });
    await r.controller.submit("/diff");
    assert.match(r.texts().at(-1)!, /````diff/);
    await r.controller.submit("/mcp");
    assert.match(r.texts().at(-1)!, /No MCP servers/);
    await r.controller.submit("/exit");
    assert.deepEqual(r.exited, [true]);
    await r.controller.close();
  });

  it("resumes with start({resume}) and fails clearly for an unknown session", async () => {
    const r = await rig(sandbox, [{ text: "one" }]);
    await r.controller.submit("topic");
    const id = r.controller.currentMeta()!.id;
    await r.controller.close();
    const again = await rig(sandbox, [{ text: "two" }], { autostart: false });
    await assert.rejects(() => again.controller.start({ resume: "nonexistent" }), /No session matches/);
    await again.controller.start({ resume: "last" });
    assert.equal(again.controller.currentMeta()?.id, id);
    assert.ok(again.texts().includes("U:topic"));
    await again.controller.close();
  });

  describe("live context percentage", () => {
    const usage = (input: number) => ({ input, output: 100, cacheRead: 0, cacheWrite: 0 });
    const tool = { name: "bash", args: { command: "true" } };

    it("falls after each reply while the run is still going", async () => {
      const seen: Array<{ percent: number | undefined; working: boolean }> = [];
      let controller: Controller | undefined;
      const r = await rig(
        sandbox,
        [
          { toolCalls: [tool], usage: usage(20_000) },
          { toolCalls: [tool], usage: usage(40_000) },
          { text: "done", usage: usage(60_000) },
        ],
        {
          onChanged: () => {
            const info = controller?.statusInfo();
            if (info) seen.push({ percent: info.contextLeftPercent, working: info.working });
          },
        },
      );
      controller = r.controller;
      await r.controller.submit("go");
      const during = seen.filter((item) => item.working && item.percent !== undefined).map((item) => item.percent!);
      const distinct = during.filter((value, index) => value !== during[index - 1]);
      assert.ok(distinct.length >= 3, `percentages during the run: ${distinct.join(",")}`);
      assert.deepEqual(
        [...distinct].sort((a, b) => b - a),
        distinct,
        "the number only falls",
      );
      await r.controller.close();
    });

    it("does not redraw when the number is unchanged", async () => {
      let changes = 0;
      const r = await rig(
        sandbox,
        [
          { toolCalls: [tool], usage: usage(1000) },
          { toolCalls: [tool], usage: usage(1000) },
          { text: "done", usage: usage(1000) },
        ],
        { onChanged: () => void changes++ },
      );
      await r.controller.submit("go");
      const afterRun = changes;
      await r.controller.close();
      // one change for working, a few for blocks; none per repeated identical percentage
      assert.ok(afterRun < 20, `redraws: ${afterRun}`);
    });

    it("keeps the last number when a run fails", async () => {
      const r = await rig(sandbox, [{ toolCalls: [tool], usage: usage(30_000) }, { error: { kind: "invalid_request", message: "boom", retryable: false } as never }]);
      await r.controller.submit("go");
      const percent = r.controller.statusInfo().contextLeftPercent;
      assert.ok(percent !== undefined && percent < 100);
      await r.controller.close();
    });

    it("updates for a reply before a cancel", async () => {
      const r = await rig(sandbox, [{ toolCalls: [{ name: "bash", args: { command: "sleep 5" } }], usage: usage(50_000) }, { hang: true }]);
      const running = r.controller.submit("go");
      await new Promise((resolve) => setTimeout(resolve, 400));
      const during = r.controller.statusInfo().contextLeftPercent;
      assert.ok(during !== undefined && during < 100, `during: ${during}`);
      r.controller.cancel();
      await running;
      await r.controller.close();
    });

    it("rises again when the framework compacts in the middle of a run, before the next reply", async () => {
      const seen: Array<{ percent: number; working: boolean }> = [];
      let controller: Controller | undefined;
      let replies = 0;
      const r = await rig(
        sandbox,
        (request) => {
          if (request.system.includes("summar") || JSON.stringify(request.messages).includes("<conversation>")) return { text: "SUMMARY" };
          replies++;
          return replies === 1 ? { toolCalls: [tool], usage: usage(90_000) } : { text: "done", usage: usage(5_000) };
        },
        {
          onChanged: () => {
            const info = controller?.statusInfo();
            if (info?.contextLeftPercent !== undefined) seen.push({ percent: info.contextLeftPercent, working: info.working });
          },
        },
      );
      controller = r.controller;
      await r.controller.submit(`go ${"word ".repeat(2000)}`);
      assert.ok(
        r.transcript.blocks().some((block) => block.kind === "compaction"),
        r.texts().join("|"),
      );
      const during = seen.filter((item) => item.working).map((item) => item.percent);
      const low = during.indexOf(Math.min(...during));
      assert.ok(low >= 0 && Math.min(...during) <= 10, `during: ${during.join(",")}`);
      assert.ok(
        during.slice(low + 1).some((value) => value > 10),
        `no rise after the compaction: ${during.join(",")}`,
      );
      await r.controller.close();
    });
  });

  describe("Shift+Tab review mode", () => {
    const tool = { name: "bash", args: { command: "sleep 0.3" } };

    it("a prompt sent while the run's tail reopens the session waits for it (formal/Session.tla)", async () => {
      const seen: string[] = [];
      let ctl: Controller | undefined;
      let last: unknown;
      const r = await rig(sandbox, [{ toolCalls: [tool] }, { text: "done" }, { toolCalls: [tool] }, { text: "second answer" }], {
        onChanged: () => {
          if (!ctl) return;
          const now = ctl.current();
          if (now !== last) seen.push(`session replaced while working=${ctl.statusInfo().working}`);
          last = now;
        },
      });
      ctl = r.controller;
      last = r.controller.current();
      const running = r.controller.submit("go");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await r.controller.cyclePermissions(); // pending: applied in the run's tail
      let second: Promise<void> | undefined;
      const stop = r.controller.driver.onEvent((event) => {
        if (event.type === "run_end" && second === undefined) {
          second = new Promise<void>((resolve) =>
            setImmediate(() => {
              r.controller.submit("next").then(resolve, resolve);
            }),
          );
        }
      });
      await running;
      await second;
      stop();
      assert.ok(!seen.includes("session replaced while working=true"), seen.join("; "));
      assert.ok(r.texts().includes("A:second answer"), r.texts().join("|"));
      assert.equal(r.controller.statusInfo().permissions, "auto");
      await r.controller.close();
    });

    it("switches at once when idle and says so in one line", async () => {
      const r = await rig(sandbox, []);
      await r.controller.submit("/permissions auto");
      await r.controller.cyclePermissions();
      assert.equal(r.controller.statusInfo().permissions, "strict");
      assert.ok(r.texts().includes("N:Permissions: strict (Shift+Tab to change)"), r.texts().join("|"));
      await r.controller.close();
    });

    it("walks strict, read-only, full-access and auto", async () => {
      const r = await rig(sandbox, []);
      const seen: string[] = [];
      await r.controller.submit("/permissions auto");
      for (let index = 0; index < 5; index++) {
        await r.controller.cyclePermissions();
        seen.push(r.controller.statusInfo().permissions);
      }
      assert.deepEqual(seen, ["strict", "read-only", "full-access", "auto", "strict"]);
      await r.controller.submit("/permissions manual");
      await r.controller.cyclePermissions();
      assert.equal(r.controller.statusInfo().permissions, "auto");
      await r.controller.close();
    });

    it("during a run only remembers the mode, shows it as pending and applies it when the run ends", async () => {
      const r = await rig(sandbox, [{ toolCalls: [tool] }, { text: "done" }]);
      const running = r.controller.submit("go");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const agentDuringRun = r.controller.current();
      await r.controller.cyclePermissions();
      assert.equal(r.controller.current(), agentDuringRun, "the agent is not reopened during a run");
      assert.equal(r.controller.statusInfo().permissions, "full-access");
      assert.equal(r.controller.statusInfo().pendingPermissions, "auto");
      await running;
      assert.equal(r.controller.statusInfo().permissions, "auto");
      assert.equal(r.controller.statusInfo().pendingPermissions, undefined);
      assert.ok(r.texts().includes("N:Permissions: auto (Shift+Tab to change)"), r.texts().join("|"));
      await r.controller.close();
    });

    it("keeps the last of several presses during a run", async () => {
      const r = await rig(sandbox, [{ toolCalls: [tool] }, { text: "done" }]);
      await r.controller.submit("/permissions auto");
      const running = r.controller.submit("go");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await r.controller.cyclePermissions();
      await r.controller.cyclePermissions();
      assert.equal(r.controller.statusInfo().pendingPermissions, "read-only");
      await running;
      assert.equal(r.controller.statusInfo().permissions, "read-only");
      await r.controller.close();
    });

    it("pressing back to the current mode during a run cancels the pending change", async () => {
      const r = await rig(sandbox, [{ toolCalls: [tool] }, { text: "done" }]);
      await r.controller.submit("/permissions auto");
      const running = r.controller.submit("go");
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (let index = 0; index < 4; index++) await r.controller.cyclePermissions();
      assert.equal(r.controller.statusInfo().pendingPermissions, undefined);
      await running;
      assert.equal(r.controller.statusInfo().permissions, "auto");
      await r.controller.close();
    });

    it("a failed switch keeps the old mode and says so", async () => {
      const r = await rig(sandbox, [], {
        openSession: (request) => {
          if (request.permissions === "strict") throw new Error("no strict today");
          return openAgentSession(request);
        },
      });
      await r.controller.submit("/permissions auto");
      await r.controller.cyclePermissions();
      assert.equal(r.controller.statusInfo().permissions, "auto");
      assert.ok(
        r.texts().some((text) => text.startsWith("N:Could not switch: no strict today")),
        r.texts().join("|"),
      );
      await r.controller.close();
    });

    it("persists every permission preset except full-access, which reopens as auto", async () => {
      for (const mode of ["auto", "strict", "read-only", "manual", "full-access"] as const) {
        const expected = mode === "full-access" ? "auto" : mode;
        const first = await rig(sandbox, [{ text: `reply ${mode}` }]);
        await first.controller.submit(`/permissions ${mode}`);
        await first.controller.submit(`topic ${mode}`);
        const id = first.controller.currentMeta()!.id;
        await first.controller.close();

        const second = await rig(sandbox, [], { autostart: false, settings: { permissions: "full-access" } });
        await second.controller.start({ resume: id });
        assert.equal(second.controller.statusInfo().permissions, expected, `resume ${mode}`);
        await second.controller.close();

        // Explicit startup override wins over the saved preset.
        const overridden = await rig(sandbox, [], { autostart: false, settings: { permissions: "auto" } });
        await overridden.controller.start({ resume: id, permissionsOverride: "full-access" });
        assert.equal(overridden.controller.statusInfo().permissions, "full-access");
        await overridden.controller.close();
      }
    });
  });

  describe("estimated context percentage", () => {
    const summarising = (request: { system: string; messages: unknown }, index: number) =>
      request.system.includes("summar") || JSON.stringify(request.messages).includes("<conversation>")
        ? { text: "SUMMARY" }
        : { text: `reply ${index}`, usage: { input: 3000, output: 50, cacheRead: 0, cacheWrite: 0 } };

    it("is exact in a normal run", async () => {
      const r = await rig(sandbox, summarising);
      await r.controller.submit("hello");
      assert.equal(r.controller.statusInfo().contextEstimated, false);
      await r.controller.close();
    });

    it("is marked after a compaction and cleared by the next reply, in /status too", async () => {
      const r = await rig(sandbox, summarising);
      await r.controller.submit(`first ${"word ".repeat(3000)}`);
      await r.controller.submit(`second ${"word ".repeat(3000)}`);
      await r.controller.submit("/compact");
      assert.equal(r.controller.statusInfo().contextEstimated, true);
      await r.controller.submit("/status");
      assert.match(r.texts().at(-1)!, /estimate until the next reply/);
      await r.controller.submit("and now?");
      assert.equal(r.controller.statusInfo().contextEstimated, false);
      await r.controller.submit("/status");
      assert.doesNotMatch(r.texts().at(-1)!, /estimate until the next reply/);
      await r.controller.close();
    });

    it("holds a user message submitted during /compact until compaction finishes, then answers it", async () => {
      let releaseSummary!: () => void;
      const summaryStarted = new Promise<void>((resolve) => {
        releaseSummary = resolve;
      });
      let finishSummary!: () => void;
      const summaryGate = new Promise<void>((resolve) => {
        finishSummary = resolve;
      });
      const base = scriptedClient((request) => {
        const text = JSON.stringify(request.messages);
        if (text.includes("context checkpoint")) return { text: "COMPACTED-STATE" };
        if (text.includes("next after compact")) return { text: text.includes("COMPACTED-STATE") ? "saw-summary" : "missed-summary" };
        return { text: "ok" };
      });
      const gatedAgent = {
        model: base.model,
        async *stream(request: Parameters<typeof base.stream>[0], signal: AbortSignal) {
          if (JSON.stringify(request.messages).includes("context checkpoint")) {
            releaseSummary();
            await summaryGate;
          }
          yield* base.stream(request, signal);
        },
      };
      const store = createSessionStore(join(sandbox.directory, "sessions"));
      const transcript = createTranscript();
      const controller = createController({
        settings: { ...DEFAULT_SETTINGS, permissions: "full-access" },
        cwd: sandbox.directory,
        home: sandbox.directory,
        env: {},
        store,
        transcript,
        surface: {
          changed: () => undefined,
          pickSession: async () => undefined,
          clearScreen: () => undefined,
          prefill: () => undefined,
          exit: () => undefined,
        },
        clients: { agent: gatedAgent },
      });
      await controller.start();
      await controller.submit(`first ${"word ".repeat(300)}`);
      await controller.submit(`second ${"word ".repeat(300)}`);

      const compacting = controller.submit("/compact");
      await summaryStarted;
      assert.equal(controller.driver.phase, "compacting");
      await controller.submit("next after compact");
      assert.deepEqual(controller.pending(), [{ kind: "queue", text: "next after compact" }]);

      finishSummary();
      await compacting;
      const replies = transcript
        .blocks()
        .filter((b) => b.kind === "assistant")
        .map((b) => (b.kind === "assistant" ? b.text : ""));
      assert.ok(replies.includes("saw-summary"), replies.join("|"));
      await controller.close();
    });
  });

  describe("a start without the key of the provider (the screen opens; the model is changed from inside)", () => {
    const bare = (settings: Partial<Settings>, startWithoutKey: boolean) => {
      const transcript = createTranscript();
      const controller = createController({
        settings: { ...DEFAULT_SETTINGS, skills: false, memory: false, browser: false, permissions: "full-access", ...settings },
        cwd: sandbox.directory,
        home: undefined,
        env: {},
        store: createSessionStore(join(sandbox.directory, "sessions")),
        transcript,
        surface: { changed() {}, pickSession: async () => undefined, clearScreen() {}, prefill() {}, exit() {} },
        ...(startWithoutKey ? { startWithoutKey } : {}),
      });
      return { controller, transcript };
    };
    const notices = (transcript: Transcript) => transcript.blocks().flatMap((block) => (block.kind === "notice" ? [`${block.level}: ${block.text}`] : []));

    it("starts, and says in one warning which variable is missing and how to change the model", async () => {
      const { controller, transcript } = bare({ provider: "deepseek" }, true);
      await controller.start();
      const said = notices(transcript);
      assert.equal(said.length, 1);
      assert.match(said[0] ?? "", /^warn: .*DEEPSEEK_API_KEY.*\/model/);
      await controller.close();
    });

    it("starts when no provider is chosen and no key is set anywhere, and it names a variable too", async () => {
      const { controller, transcript } = bare({}, true);
      await controller.start();
      assert.match(notices(transcript)[0] ?? "", /^warn: .*_API_KEY/);
      await controller.close();
    });

    it("still fails at the start when it is not asked for (exec, ACP), and for a provider that does not exist", async () => {
      await assert.rejects(bare({ provider: "deepseek" }, false).controller.start(), /DEEPSEEK_API_KEY/);
      await assert.rejects(async () => bare({ provider: "no-such" }, true), /unknown provider "no-such"/);
    });

    it("says nothing when the key is there", async () => {
      const transcript = createTranscript();
      const controller = createController({
        settings: { ...DEFAULT_SETTINGS, skills: false, memory: false, browser: false, permissions: "full-access", provider: "deepseek" },
        cwd: sandbox.directory,
        home: undefined,
        env: { DEEPSEEK_API_KEY: "test-only" },
        store: createSessionStore(join(sandbox.directory, "sessions")),
        transcript,
        surface: { changed() {}, pickSession: async () => undefined, clearScreen() {}, prefill() {}, exit() {} },
        startWithoutKey: true,
      });
      await controller.start();
      assert.deepEqual(notices(transcript), []);
      await controller.close();
    });
  });
});
