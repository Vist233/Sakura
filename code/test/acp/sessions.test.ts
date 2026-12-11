import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { providerFor } from "../../src/acp/auth.ts";
import { createLogger } from "../../src/acp/log.ts";
import { createSessions } from "../../src/acp/sessions.ts";
import { AcpError } from "../../src/acp/types.ts";
import { DEFAULT_SETTINGS } from "../../src/config.ts";
import { createSessionStore } from "../../src/session-store.ts";
import { makeSandbox, openScripted } from "../support/harness.ts";
import type { Sandbox } from "../support/harness.ts";
import { createAcpAgent } from "../../src/acp/agent.ts";

describe("providerFor (L1)", () => {
  it("returns the chosen provider when its key is set, and never reads the value", () => {
    assert.equal(providerFor({ ...DEFAULT_SETTINGS, provider: "deepseek" }, { DEEPSEEK_API_KEY: "x" }), "deepseek");
    assert.equal(providerFor(DEFAULT_SETTINGS, { OPENAI_API_KEY: "x" }), "openai");
  });

  it("asks for authentication, naming the variable, when the chosen provider has no key", () => {
    assert.throws(
      () => providerFor({ ...DEFAULT_SETTINGS, provider: "openai" }, {}),
      (error) => error instanceof AcpError && error.code === -32000 && /OPENAI_API_KEY/.test(error.message) && (error.data as { keyEnv: string }).keyEnv === "OPENAI_API_KEY",
    );
  });

  it("asks for authentication when no provider has a key, and when the chosen one is unknown", () => {
    for (const settings of [DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, provider: "nope" }]) {
      assert.throws(
        () => providerFor(settings, {}),
        (error) => error instanceof AcpError && error.code === -32000,
      );
    }
  });
});

describe("sessions (L1, with a scripted agent)", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  const make = (script: Parameters<typeof openScripted>[1]) => {
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    return createSessions({
      settings: DEFAULT_SETTINGS,
      store,
      env: {},
      permissions: "auto",
      log: createLogger(() => undefined, "off"),
      clients: { agent: undefined as never },
      open: async () => (await openScripted(sandbox, script)).session,
    });
  };

  it("titles the session from the first prompt so it shows in `sakuracode sessions`", async () => {
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const sessions = createSessions({
      settings: DEFAULT_SETTINGS,
      store,
      env: {},
      permissions: "auto",
      log: createLogger(() => undefined, "off"),
      clients: { agent: undefined as never },
      open: async () => (await openScripted(sandbox, [{ text: "ok" }])).session,
    });
    const id = await sessions.create(sandbox.directory);
    assert.equal((await store.get(id))?.title, undefined);
    await sessions.run(id, "fix the build please", async () => undefined);
    assert.equal((await store.get(id))?.title, "fix the build please");
    assert.match(await sessions.status(id), /Idle compaction\*\* \| off/);
    await sessions.closeAll();
  });

  it("gives every session of the process the same browser keeper, and closes the browser when the process ends (not when a session is reopened)", async () => {
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const keepers = new Set<unknown>();
    let closed = 0;
    const sessions = createSessions({
      settings: DEFAULT_SETTINGS,
      store,
      env: {},
      permissions: "auto",
      log: createLogger(() => undefined, "off"),
      clients: { agent: undefined as never },
      open: async (request) => {
        keepers.add(request.browserKeeper);
        request.browserKeeper!.current ??= { plugin: { name: "browser", setup() {} }, close: async () => void closed++ };
        return (await openScripted(sandbox, [{ text: "ok" }])).session;
      },
    });
    const first = await sessions.create(sandbox.directory);
    await sessions.setConfig(first, "mode", "read-only");
    assert.equal(keepers.size, 1, "the same keeper for the first open and the reopen");
    assert.equal(closed, 0);
    await sessions.closeAll();
    assert.equal(closed, 1);
  });

  it("opens a stored session only once when two restore requests overlap", async () => {
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const { id } = await store.create({ cwd: sandbox.directory, provider: "scripted", model: "test" });
    let opened = 0;
    const sessions = createSessions({
      settings: DEFAULT_SETTINGS,
      store,
      env: {},
      permissions: "auto",
      log: createLogger(() => undefined, "off"),
      clients: { agent: undefined as never },
      open: async () => {
        opened++;
        return (await openScripted(sandbox, [{ text: "ok" }])).session;
      },
    });
    try {
      await Promise.all([sessions.load(id, sandbox.directory), sessions.load(id, sandbox.directory)]);
      assert.equal(opened, 1);
    } finally {
      await sessions.closeAll();
    }
  });

  it("keeps the chosen thinking level when the session is loaded again", async () => {
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const levels: Array<string | undefined> = [];
    const build = () =>
      createSessions({
        settings: { ...DEFAULT_SETTINGS, provider: "deepseek" },
        store,
        env: { DEEPSEEK_API_KEY: "x" },
        permissions: "auto",
        log: createLogger(() => undefined, "off"),
        clients: { agent: undefined as never },
        open: async (request) => {
          levels.push(request.thinking);
          const { session } = await openScripted(sandbox, [{ text: "ok" }]);
          return Object.assign(session, { thinking: request.thinking });
        },
      });
    const first = build();
    const id = await first.create(sandbox.directory);
    await first.setConfig(id, "reasoning_effort", "high");
    await first.run(id, "hello", async () => undefined);
    await first.closeAll();
    assert.equal((await store.get(id))?.thinking, "high");
    const second = build();
    await second.load(id, sandbox.directory);
    assert.equal(levels.at(-1), "high");
    const level = second.configOptions(id).find((option) => option.id === "reasoning_effort");
    assert.equal(level?.currentValue, "high");
    await second.closeAll();
  });

  it("explicit startup thinking wins over saved thinking on load, including off", async () => {
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const meta = await store.create({ cwd: sandbox.directory, provider: "deepseek", model: "saved-model" });
    await store.update(meta.id, { thinking: "high" });
    for (const thinking of ["low", "off"] as const) {
      let opened: string | undefined;
      const sessions = createSessions({
        settings: { ...DEFAULT_SETTINGS, provider: "deepseek", thinking },
        store,
        env: {},
        permissions: "auto",
        clients: { agent: undefined as never },
        log: createLogger(() => undefined, "off"),
        open: async (request) => {
          opened = request.thinking;
          return Object.assign((await openScripted(sandbox, [])).session, { thinking: request.thinking });
        },
      });
      try {
        await sessions.load(meta.id, sandbox.directory);
        assert.equal(opened, thinking);
      } finally {
        await sessions.closeAll();
      }
    }
  });

  it("passes the configured run time limit on creation and configuration rebuild", async () => {
    const limits: Array<number | undefined> = [];
    const sessions = createSessions({
      settings: { ...DEFAULT_SETTINGS, provider: "deepseek", timeLimitSeconds: 17 },
      store: createSessionStore(join(sandbox.directory, "sessions")),
      env: {},
      permissions: "auto",
      clients: { agent: undefined as never },
      log: createLogger(() => undefined, "off"),
      open: async (request) => {
        limits.push(request.timeLimitSeconds);
        return Object.assign((await openScripted(sandbox, [])).session, { thinking: request.thinking });
      },
    });
    try {
      const id = await sessions.create(sandbox.directory);
      await sessions.setConfig(id, "reasoning_effort", "low");
      assert.deepEqual(limits, [17, 17]);
    } finally {
      await sessions.closeAll();
    }
  });

  it("does not compact a replacement agent using a stale context measurement", async () => {
    let measured!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => (measured = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    let opened = 0;
    let compactions = 0;
    const sessions = createSessions({
      settings: { ...DEFAULT_SETTINGS, provider: "deepseek" },
      store: createSessionStore(join(sandbox.directory, "sessions")),
      env: {},
      permissions: "auto",
      clients: { agent: undefined as never },
      log: createLogger(() => undefined, "off"),
      open: async (request) => {
        const { session } = await openScripted(sandbox, []);
        const first = ++opened === 1;
        const context = session.agent.context.bind(session.agent);
        session.agent.context = async () => {
          if (!first) return context();
          measured();
          await gate;
          return { tokens: 5000, window: 100_000, free: 95_000, compactAt: 83_000 };
        };
        const run = session.agent.run.bind(session.agent);
        session.agent.run = (input, options) => {
          if (options?.compact) compactions++;
          return run(input, options);
        };
        return { ...session, thinking: request.thinking };
      },
    });
    try {
      const id = await sessions.create(sandbox.directory);
      const pending = sessions.compactIdle(id, 1000);
      await started;
      await sessions.setConfig(id, "reasoning_effort", "low");
      release();
      await pending;
      assert.equal(compactions, 0);
    } finally {
      release();
      await sessions.closeAll();
    }
  });

  it("a failing event sink cancels the run and the session can be used again", async () => {
    const sessions = make([{ text: "one two three", chunkSize: 3 }, { text: "again" }]);
    const id = await sessions.create(sandbox.directory);
    await assert.rejects(
      sessions.run(id, "go", async () => {
        throw new Error("client went away");
      }),
      /client went away/,
    );
    const turn = await sessions.run(id, "again", async () => undefined);
    assert.equal(turn.result.reason, "done");
    await sessions.closeAll();
  });

  it("closeAll cancels a running turn", async () => {
    const sessions = make([{ hang: true }]);
    const id = await sessions.create(sandbox.directory);
    const running = sessions.run(id, "hang", async () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await sessions.closeAll();
    assert.equal((await running).cancelled, true);
    assert.equal(sessions.has(id), false);
  });

  it("keeps the session busy until a turn with a broken event sink has stopped", async () => {
    let finish!: (result: { reason: "cancelled" }) => void;
    const finished = new Promise<{ reason: "cancelled" }>((resolve) => {
      finish = resolve;
    });
    let cancel!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    let publish!: () => void;
    const publishing = new Promise<void>((resolve) => {
      publish = resolve;
    });
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const sessions = createSessions({
      settings: DEFAULT_SETTINGS,
      store,
      env: {},
      permissions: "auto",
      log: createLogger(() => undefined, "off"),
      clients: { agent: undefined as never },
      open: async () => {
        const { session } = await openScripted(sandbox, [{ text: "recovered" }]);
        const run = session.agent.run.bind(session.agent);
        session.agent.run = (input, options) => {
          if (input !== "disconnect") return run(input, options);
          return {
            events: (async function* () {
              await publishing;
              yield { type: "run_start" } as const;
            })(),
            result: finished,
            cancel,
            queue() {},
            steer() {},
          };
        };
        return session;
      },
    });
    const id = await sessions.create(sandbox.directory);
    const failed = assert.rejects(
      sessions.run(id, "disconnect", async () => {
        throw new Error("client disconnected");
      }),
      /client disconnected/,
    );
    publish();
    await cancelled;
    try {
      assert.equal(sessions.busy(id), true);
      await assert.rejects(
        sessions.run(id, "too early", async () => undefined),
        (error) => error instanceof AcpError && error.code === -32001,
      );
    } finally {
      finish({ reason: "cancelled" });
      await failed;
    }
    try {
      assert.equal((await sessions.run(id, "again", async () => undefined)).result.reason, "done");
    } finally {
      await sessions.closeAll();
    }
  });

  it("a prompt that arrives during an idle compaction waits for it and then runs; it is not refused as busy", async () => {
    const order: string[] = [];
    const openedThinking: Array<string | undefined> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fakeAgent = {
      context: async () => ({ tokens: 5000, window: 100_000, free: 95_000, compactAt: 83_000 }),
      log: { branch: async () => [] },
      run: (_input: unknown, options?: { compact?: boolean }) => {
        const compact = options?.compact === true;
        order.push(compact ? "compaction starts" : "prompt starts");
        return {
          events: (async function* () {
            if (compact) {
              await gate;
              yield { type: "compaction", tokensBefore: 5000 };
              order.push("compaction ends");
            }
          })(),
          result: Promise.resolve({ reason: "done" }),
          cancel() {},
        };
      },
      close: async () => undefined,
    };
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const sessions = createSessions({
      settings: { ...DEFAULT_SETTINGS, provider: "deepseek" },
      store,
      env: {},
      permissions: "auto",
      log: createLogger(() => undefined, "off"),
      clients: { agent: undefined as never },
      open: async (request) => {
        openedThinking.push(request.thinking);
        return {
          agent: fakeAgent,
          provider: "scripted",
          model: "m",
          contextWindow: 100_000,
          thinking: request.thinking,
          permissions: "auto",
          redaction: false,
          sessionId: "x",
          close: async () => undefined,
        } as never;
      },
    });
    const id = await sessions.create(sandbox.directory);
    const compacting = sessions.compactIdle(id, 1000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sessions.busy(id), true);
    await sessions.setConfig(id, "reasoning_effort", "low");
    const controller = new AbortController();
    const cancelledPrompt = sessions.run(id, "do not run this", async () => undefined, { signal: controller.signal });
    controller.abort();
    assert.equal((await cancelledPrompt).cancelled, true, "cancellation returns before compaction finishes");
    const prompt = sessions.run(id, "hello", async () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, ["compaction starts"], "the prompt has not started yet");
    release();
    await compacting;
    assert.equal(openedThinking.at(-1), "low", "background compaction applies pending settings before the next prompt can run");
    assert.equal((await prompt).result.reason, "done");
    assert.deepEqual(order, ["compaction starts", "compaction ends", "prompt starts"]);
    await sessions.closeAll();
  });

  it("a session opened after shutdown closes itself instead of registering", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const opening = new Promise<void>((resolve) => (entered = resolve));
    let closes = 0;
    let sessionId = "";
    const sessions = createSessions({
      settings: DEFAULT_SETTINGS,
      store: createSessionStore(join(sandbox.directory, "late-open")),
      env: {},
      permissions: "auto",
      clients: { agent: undefined as never },
      log: createLogger(() => undefined, "off"),
      open: async (request) => {
        const { session } = await openScripted(sandbox, [{ text: "ok" }]);
        sessionId = request.sessionId;
        entered();
        await gate;
        return {
          ...session,
          close: async () => {
            closes++;
            await session.close();
          },
        };
      },
    });
    const creating = sessions.create(sandbox.directory);
    try {
      await opening;
      await sessions.closeAll();
      release();
      await assert.rejects(creating, /closed while the session was opening/);
      assert.equal(closes, 1);
      assert.equal(sessions.has(sessionId), false);
    } finally {
      release();
      await creating.catch(() => undefined);
      await sessions.closeAll();
    }
  });

  it("shutdown waits for a rebuilding agent and closes the replacement", async () => {
    const store = createSessionStore(join(sandbox.directory, "shutdown-sessions"));
    const made: Array<Awaited<ReturnType<typeof openScripted>>["session"]> = [];
    const closed: number[] = [];
    let entered!: () => void;
    const opening = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sessions = createSessions({
      settings: { ...DEFAULT_SETTINGS, provider: "deepseek" },
      store,
      env: {},
      permissions: "auto",
      clients: { agent: undefined as never },
      log: createLogger(() => undefined, "off"),
      open: async (request) => {
        const { session } = await openScripted(sandbox, [{ text: "ok" }]);
        const index = made.push(session);
        if (index === 2) {
          entered();
          await gate;
        }
        return {
          ...session,
          thinking: request.thinking,
          close: async () => {
            closed.push(index);
            await session.close();
          },
        };
      },
    });
    try {
      const id = await sessions.create(sandbox.directory);
      const switching = sessions.setConfig(id, "reasoning_effort", "low");
      await opening;
      const stopping = sessions.closeAll();
      release();
      await switching.catch(() => undefined);
      await stopping;
      assert.ok(closed.includes(2), "the replacement agent must not outlive closeAll");
    } finally {
      release();
      await sessions.closeAll();
      await Promise.allSettled(made.map((session) => session.close()));
    }
  });

  it("an already aborted prompt never starts a new model run", async () => {
    const sessions = make([{ text: "should not run" }]);
    const id = await sessions.create(sandbox.directory);
    const controller = new AbortController();
    controller.abort();
    const result = await sessions.run(id, "cancelled before start", async () => undefined, { signal: controller.signal });
    try {
      assert.equal(result.cancelled, true);
      assert.equal(
        (await sessions.history(id)).some((entry) => entry.type === "message"),
        false,
      );
    } finally {
      await sessions.closeAll();
    }
  });

  it("session/cancel during prompt preparation prevents execution and releases the prompt", async () => {
    const sessions = make([{ text: "should not run" }]);
    const id = await sessions.create(sandbox.directory);
    let entered!: () => void;
    const preparing = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const agent = createAcpAgent({
      sessions: {
        ...sessions,
        saveImages: async () => {
          entered();
          await gate;
          return [];
        },
      },
      identity: { name: "test", title: "test", version: "test" },
      log: createLogger(() => undefined, "off"),
    });
    const channel = { update: async () => undefined };
    const run = agent.prompt({ sessionId: id, prompt: [{ type: "text", text: "never send" }] }, channel);
    await preparing;
    await agent.cancel({ sessionId: id });
    release();
    try {
      assert.equal((await run).stopReason, "cancelled");
      assert.equal(
        (await sessions.history(id)).some((entry) => entry.type === "message"),
        false,
      );
      assert.equal((await agent.prompt({ sessionId: id, prompt: [{ type: "text", text: "now run" }] }, channel)).stopReason, "end_turn");
    } finally {
      await sessions.closeAll();
    }
  });
});
