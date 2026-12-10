// L3: the real binary over real pipes. Stdout must carry protocol lines and nothing else.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import type { ClientConnection, SessionNotification } from "@agentclientprotocol/sdk";

const binary = new URL("../../bin/sakuracode.mjs", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Running {
  child: ChildProcessWithoutNullStreams;
  connection: ClientConnection;
  updates: SessionNotification[];
  stdout: string[];
  stderr: string[];
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  startedAt: number;
}

describe("sakuracode acp as a real process (L3)", () => {
  let directory: string;
  let running: Running | undefined;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "sakuracode-acp-"));
    running = undefined;
  });
  afterEach(async () => {
    running?.child.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  });

  async function launch(turns: unknown[] | undefined, env: Record<string, string> = {}, args: string[] = []): Promise<Running> {
    const script = join(directory, "script.json");
    if (turns) await writeFile(script, JSON.stringify(turns));
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", binary, "acp", ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH ?? "", HOME: directory, SAKURA_HOME: join(directory, "home"), ...(turns ? { SAKURACODE_FAUX_SCRIPT: script } : {}), ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const lines = (target: string[]) => {
      let pending = "";
      return (chunk: Buffer) => {
        pending += chunk.toString();
        const parts = pending.split("\n");
        pending = parts.pop() ?? "";
        target.push(...parts);
      };
    };
    const tee = new PassThrough();
    child.stdout.on("data", lines(stdout));
    child.stdout.pipe(tee);
    child.stderr.on("data", lines(stderr));
    const updates: SessionNotification[] = [];
    const connection = client()
      .onNotification(methods.client.session.update, ({ params }) => void updates.push(params))
      .connect(ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(tee) as ReadableStream<Uint8Array>));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    running = { child, connection, updates, stdout, stderr, exit, startedAt: Date.now() };
    return running;
  }

  const handshake = async (r: Running) => {
    await r.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    return r.connection.agent.request(methods.agent.session.new, { cwd: directory, mcpServers: [] });
  };
  const assertProtocolOnly = (lines: string[]) => {
    for (const line of lines) {
      if (line === "") continue;
      const parsed = JSON.parse(line) as { jsonrpc?: string };
      assert.equal(parsed.jsonrpc, "2.0", `not a protocol line on stdout: ${line.slice(0, 120)}`);
    }
  };

  it("serves a whole session; stdout has only JSON-RPC lines, stderr only JSON log lines", async () => {
    const r = await launch([{ reasoning: "hm", text: "Hello over pipes" }], { SAKURACODE_ACP_LOG: "info" });
    const started = await handshake(r);
    const initializedAfter = Date.now() - r.startedAt;
    const response = await r.connection.agent.request(methods.agent.session.prompt, { sessionId: started.sessionId, prompt: [{ type: "text", text: "hi" }] });
    assert.equal(response.stopReason, "end_turn");
    assert.ok(r.updates.some((item) => item.update.sessionUpdate === "agent_message_chunk"));
    assert.ok(r.stdout.length >= 4, "initialize, session/new, updates and the prompt response");
    assertProtocolOnly(r.stdout);
    assert.ok(r.stderr.length > 0, "the logs go to stderr");
    for (const line of r.stderr) assert.equal(typeof (JSON.parse(line) as { level?: string }).level, "string", line);
    console.log(`acp startup to a created session: ${initializedAfter} ms`);
    assert.ok(initializedAfter < 8000, `startup took ${initializedAfter} ms`);
  });

  it("session/new lists the providers of the config file as models, and set_config_option switches over real pipes", async () => {
    await mkdir(join(directory, "home"), { recursive: true });
    await writeFile(
      join(directory, "home", "config.toml"),
      '[providers.commandcode]\nbase_url = "https://api.commandcode.ai/provider/v1"\nmodel = "deepseek/deepseek-v4-flash"\nkey_env = "COMMANDCODE_API_KEY"\ncontext_window = 1000000\ncompat = "deepseek"\n',
    );
    const r = await launch([{ text: "x" }], { COMMANDCODE_API_KEY: "test-not-a-key" });
    const created = await handshake(r);
    const model = (created.configOptions ?? []).find((option) => option.id === "model");
    assert.ok(model && model.type === "select");
    const values = model.options.flatMap((option) => ("value" in option ? [option.value] : []));
    assert.ok(values.includes("commandcode"), values.join(","));
    const names = model.options.flatMap((option) => ("name" in option ? [option.name] : []));
    assert.ok(names.includes("deepseek/deepseek-v4-flash (commandcode)"));
    const changed = await r.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: created.sessionId, configId: "model", value: "commandcode" });
    assert.equal(changed.configOptions.find((option) => option.id === "model")?.currentValue, "commandcode");
    assertProtocolOnly(r.stdout);
  });

  it("preserves complete edit and overwrite diffs through a cold process restart", async () => {
    const before = "header\none two three\nfooter\n";
    const after = "header\none 2 THREE\nfooter\n";
    await writeFile(join(directory, "sample.txt"), before);
    await writeFile(join(directory, "overwrite.txt"), "original");
    const script = [
      {
        toolCalls: [
          {
            id: "edit",
            name: "edit",
            args: {
              path: "sample.txt",
              edits: [
                { oldText: "two", newText: "2" },
                { oldText: "three", newText: "THREE" },
              ],
            },
          },
          { id: "write", name: "write", args: { path: "overwrite.txt", content: "replacement" } },
        ],
      },
      { text: "done" },
    ];
    const first = await launch(script, {}, ["--permissions", "full-access"]);
    const { sessionId } = await handshake(first);
    await first.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "apply the edits" }] });
    const diffs = (process: Running) => process.updates.flatMap(({ update }) => (update.sessionUpdate === "tool_call_update" ? (update.content?.filter((part) => part.type === "diff") ?? []) : []));
    const expected = [
      { type: "diff", path: join(directory, "sample.txt"), oldText: before, newText: after },
      { type: "diff", path: join(directory, "overwrite.txt"), oldText: "original", newText: "replacement" },
    ];
    assert.deepEqual(diffs(first), expected);
    assert.equal(await readFile(join(directory, "sample.txt"), "utf8"), after);
    first.child.stdin.end();
    assert.equal((await first.exit).code, 0);
    // Replay must use the old log, even after another program changes today's files.
    await writeFile(join(directory, "sample.txt"), "unrelated later version");
    await writeFile(join(directory, "overwrite.txt"), "another later version");
    const reopened = await launch(script, {}, ["--permissions", "full-access"]);
    await reopened.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    await reopened.connection.agent.request(methods.agent.session.load, { sessionId, cwd: directory, mcpServers: [] });
    assert.deepEqual(diffs(reopened), expected);
    assertProtocolOnly(first.stdout);
    assertProtocolOnly(reopened.stdout);
  });

  it("replays image bytes after a cold process restart and source deletion; the log names the image file instead of holding its bytes", async () => {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGN4uXjTfwAH9QM+2MSGHgAAAABJRU5ErkJggg==";
    await writeFile(join(directory, "pixel.png"), Buffer.from(data, "base64"));
    const first = await launch([{ toolCalls: [{ name: "read", id: "image", args: { path: "pixel.png" } }] }, { text: "seen" }], {}, ["--permissions", "full-access"]);
    const { sessionId } = await handshake(first);
    await first.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "read it" }] });
    first.child.stdin.end();
    assert.equal((await first.exit).code, 0);
    await rm(join(directory, "pixel.png"));
    const second = await launch([], {}, ["--permissions", "full-access"]);
    await second.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    await second.connection.agent.request(methods.agent.session.load, { sessionId, cwd: directory, mcpServers: [] });
    for (const process of [first, second]) {
      const card = process.updates.find(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "image")?.update;
      assert.ok(card?.sessionUpdate === "tool_call_update");
      assert.ok(card.content?.some((part) => part.type === "content" && part.content.type === "image" && part.content.data === data));
      assertProtocolOnly(process.stdout);
    }
    second.child.stdin.end();
    assert.equal((await second.exit).code, 0);

    const sessions = join(directory, "home", "sessions");
    const log = await readFile(join(sessions, `${sessionId}.jsonl`), "utf8");
    assert.ok(!log.includes(data), "the session log must not hold the image bytes");
    assert.match(log, /"customType":"acp_image_file"/);
    const files = await readdir(join(sessions, `${sessionId}.images`));
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^[0-9a-f]{16}\.png$/);

    // without the file, the replayed card says the preview is omitted instead of failing
    await rm(join(sessions, `${sessionId}.images`), { recursive: true });
    const third = await launch([], {}, ["--permissions", "full-access"]);
    await third.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    await third.connection.agent.request(methods.agent.session.load, { sessionId, cwd: directory, mcpServers: [] });
    const card = third.updates.find(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "image")?.update;
    assert.ok(card?.sessionUpdate === "tool_call_update");
    assert.ok(!card.content?.some((part) => part.type === "content" && part.content.type === "image"));
    assert.match(JSON.stringify(card.content), /1 image preview\(s\) omitted/);
    assertProtocolOnly(third.stdout);
    third.child.stdin.end();
    assert.equal((await third.exit).code, 0);
  });

  it("sends CommandCode effort on the wire, restores it, and honors explicit startup off in a new process", async () => {
    const home = join(directory, "home");
    const wire = join(directory, "wire.jsonl");
    const stub = join(directory, "fetch.mjs");
    await mkdir(home);
    await writeFile(
      join(home, "config.toml"),
      [
        'provider = "commandcode"',
        "[providers.commandcode]",
        'base_url = "https://api.commandcode.ai/provider/v1"',
        'model = "deepseek/deepseek-v4.1-flash"',
        'key_env = "COMMANDCODE_API_KEY"',
        'compat = "commandcode-deepseek"',
      ].join("\n"),
    );
    await writeFile(
      stub,
      `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (url, init) => {
        if (url !== "https://api.commandcode.ai/provider/v1/chat/completions") throw new Error("unexpected endpoint");
        const { model, thinking, reasoning_effort } = JSON.parse(init.body);
        appendFileSync(${JSON.stringify(wire)}, JSON.stringify({ model, thinking: thinking?.type, effort: reasoning_effort }) + "\\n");
        return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\\n\\ndata: [DONE]\\n\\n');
      };
    `,
    );
    const env = { COMMANDCODE_API_KEY: "test-only", NODE_OPTIONS: `--import=${pathToFileURL(stub).href}` };
    const r = await launch(undefined, env, ["--yolo"]);
    const { sessionId, configOptions } = await handshake(r);
    const thinking = (options: typeof configOptions) => options?.find((option) => option.id === "reasoning_effort");
    const selector = thinking(configOptions);
    assert.ok(selector?.type === "select");
    assert.deepEqual(
      selector.options.map((entry) => ("value" in entry ? entry.value : undefined)),
      ["off", "low", "medium", "high", "xhigh", "max"],
    );
    const prompt = (run: Running) => run.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "Reply OK." }] });
    for (const value of ["off", "xhigh", "max"]) {
      const result = await r.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "reasoning_effort", value });
      assert.equal(thinking(result.configOptions)?.currentValue, value);
      assert.equal((await prompt(r)).stopReason, "end_turn");
    }
    r.child.stdin.end();
    assert.equal((await r.exit).code, 0);
    const resumed = await launch(undefined, env, ["--yolo"]);
    await resumed.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    const listed = await resumed.connection.agent.request(methods.agent.session.list, { cwd: directory });
    assert.deepEqual(
      listed.sessions.map((session) => session.sessionId),
      [sessionId],
    );
    const loaded = await resumed.connection.agent.request(methods.agent.session.resume, { sessionId, cwd: directory });
    assert.equal(thinking(loaded?.configOptions)?.currentValue, "max");
    assert.ok(!resumed.updates.some(({ update }) => update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk"));
    assert.equal((await prompt(resumed)).stopReason, "end_turn");
    resumed.child.stdin.end();
    assert.equal((await resumed.exit).code, 0);
    const overridden = await launch(undefined, env, ["--yolo", "--thinking", "off"]);
    await overridden.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    const restored = await overridden.connection.agent.request(methods.agent.session.resume, { sessionId, cwd: directory });
    assert.equal(thinking(restored?.configOptions)?.currentValue, "off");
    assert.equal((await prompt(overridden)).stopReason, "end_turn");
    overridden.child.stdin.end();
    assert.equal((await overridden.exit).code, 0);
    const requests = (await readFile(wire, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      requests,
      ["off", "xhigh", "max", "max", "off"].map((effort) => ({
        model: "deepseek/deepseek-v4.1-flash",
        thinking: effort === "off" ? "disabled" : "enabled",
        effort,
      })),
    );
  });

  it("a level the model lacks becomes the nearest one above it, or its highest, on the wire and in the selector", async () => {
    const home = join(directory, "home");
    const wire = join(directory, "wire.jsonl");
    const stub = join(directory, "fetch.mjs");
    await mkdir(home);
    await writeFile(
      join(home, "config.toml"),
      [
        'provider = "commandcode"',
        "[providers.commandcode]",
        'base_url = "https://api.commandcode.ai/provider/v1"',
        'model = "deepseek/deepseek-v4.1-flash"',
        'key_env = "COMMANDCODE_API_KEY"',
        'compat = "commandcode-deepseek"',
        "[providers.lab]",
        'base_url = "https://lab.example/v1"',
        'model = "lab-model"',
        'key_env = "LAB_API_KEY"',
        'compat = "openai"',
      ].join("\n"),
    );
    await writeFile(
      stub,
      `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (url, init) => {
        const { model, reasoning_effort } = JSON.parse(init.body);
        appendFileSync(${JSON.stringify(wire)}, JSON.stringify({ model, effort: reasoning_effort }) + "\\n");
        return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\\n\\ndata: [DONE]\\n\\n');
      };
    `,
    );
    const env = { COMMANDCODE_API_KEY: "test-only", LAB_API_KEY: "test-only", NODE_OPTIONS: `--import=${pathToFileURL(stub).href}` };
    const effort = (options: Array<{ id: string; currentValue?: unknown }> | null | undefined) => options?.find((option) => option.id === "reasoning_effort")?.currentValue;
    const prompt = (run: Running, sessionId: string) => run.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "Reply OK." }] });

    // explicit max at startup on a model up to high: high, no error
    const lab = await launch(undefined, env, ["--yolo", "--provider", "lab", "--thinking", "max"]);
    const fresh = await handshake(lab);
    assert.equal(effort(fresh.configOptions), "high");
    assert.equal((await prompt(lab, fresh.sessionId)).stopReason, "end_turn");
    lab.child.stdin.end();
    assert.equal((await lab.exit).code, 0);

    // xhigh on a model that has it stays xhigh; switching to the model up to high makes it high
    const cc = await launch(undefined, env, ["--yolo", "--thinking", "xhigh"]);
    const session = await handshake(cc);
    assert.equal(effort(session.configOptions), "xhigh");
    assert.equal((await prompt(cc, session.sessionId)).stopReason, "end_turn");
    const switched = await cc.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: session.sessionId, configId: "model", value: "lab" });
    assert.equal(effort(switched.configOptions), "high");
    assert.equal((await prompt(cc, session.sessionId)).stopReason, "end_turn");
    cc.child.stdin.end();
    assert.equal((await cc.exit).code, 0);

    const requests = (await readFile(wire, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(requests, [
      { model: "lab-model", effort: "high" },
      { model: "deepseek/deepseek-v4.1-flash", effort: "xhigh" },
      { model: "lab-model", effort: "high" },
    ]);
  });

  it("enforces a run time limit through the real ACP binary", async () => {
    const r = await launch([{ toolCalls: [{ name: "bash", args: { command: "sleep 5; touch exceeded-budget", timeout: 10 } }] }, { text: "must not continue" }], {}, [
      "--permissions",
      "full-access",
      "--time-limit",
      "1",
    ]);
    const { sessionId } = await handshake(r);
    const answer = await r.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "run" }] });
    assert.equal(answer.stopReason, "refusal");
    await assert.rejects(readFile(join(directory, "exceeded-budget")), { code: "ENOENT" });
    assert.match(JSON.stringify(r.updates), /budget is used up/);
    assertProtocolOnly(r.stdout);
  });

  it("tool cards, the context meter and the command menu travel over real pipes, and stdout stays protocol-only", async () => {
    const r = await launch(
      [{ toolCalls: [{ name: "bash", id: "p1", args: { command: "echo over-the-pipe" } }] }, { text: "done", usage: { input: 2000, output: 20, cacheRead: 0, cacheWrite: 0 } }],
      {},
      ["--yolo"],
    );
    const started = await handshake(r);
    await r.connection.agent.request(methods.agent.session.prompt, { sessionId: started.sessionId, prompt: [{ type: "text", text: "run" }] });
    const kinds = r.updates.map((item) => item.update.sessionUpdate);
    for (const kind of ["tool_call", "tool_call_update", "usage_update", "agent_message_chunk"] as const) assert.ok(kinds.includes(kind), `${kind} in ${kinds.join(",")}`);
    assertProtocolOnly(r.stdout);
    await sleep(100);
    assert.ok(r.updates.some((item) => item.update.sessionUpdate === "available_commands_update"));
  });

  it("closing stdin ends the process with exit code 0", async () => {
    const r = await launch([{ text: "x" }]);
    await handshake(r);
    r.child.stdin.end();
    const done = await Promise.race([r.exit, sleep(5000).then(() => undefined)]);
    assert.ok(done, "the process did not exit");
    assert.equal(done.code, 0);
    assertProtocolOnly(r.stdout);
  });

  it("SIGTERM during a running turn ends the process cleanly", async () => {
    const r = await launch([{ hang: true }]);
    const started = await handshake(r);
    const pending = r.connection.agent.request(methods.agent.session.prompt, { sessionId: started.sessionId, prompt: [{ type: "text", text: "wait" }] }).catch(() => undefined);
    await sleep(300);
    r.child.kill("SIGTERM");
    const done = await Promise.race([r.exit, sleep(5000).then(() => undefined)]);
    assert.ok(done, "the process did not exit");
    assert.equal(done.code, 0);
    await pending;
    assertProtocolOnly(r.stdout);
  });

  it("without a key and without the test hook, session/new asks for authentication and stdout stays clean", async () => {
    const r = await launch(undefined);
    await r.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    await assert.rejects(
      r.connection.agent.request(methods.agent.session.new, { cwd: directory, mcpServers: [] }),
      (error: { code?: number; message: string }) => error.code === -32000 && /API_KEY/.test(error.message),
    );
    assertProtocolOnly(r.stdout);
    r.child.stdin.end();
    assert.equal((await r.exit).code, 0);
  });

  it("review mode: always offers full-access, honors config and flags on start, and downgrades full-access to auto on cold reopen", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(directory, "home"), { recursive: true });
    await writeFile(join(directory, "home", "config.toml"), 'permissions = "full-access"\n');
    const modes: string[] = [];
    const offered: boolean[] = [];
    const sessionsCreated: string[] = [];
    for (const args of [[], ["--permissions", "strict"], ["--yolo"]]) {
      const r = await launch([{ text: "x" }], { SAKURACODE_ACP_LOG: "info" }, args);
      const started = await handshake(r);
      sessionsCreated.push(started.sessionId);
      r.child.stdin.end();
      await r.exit;
      modes.push(/"permissions":"([a-z-]+)"/.exec(r.stderr.join("\n"))?.[1] ?? "none");
      const mode = (started.configOptions ?? []).find((option) => option.id === "mode");
      offered.push(mode && mode.type === "select" ? mode.options.flatMap((option) => ("value" in option ? [option.value] : [])).includes("full-access") : false);
    }
    assert.deepEqual(modes, ["full-access", "strict", "full-access"]);
    assert.deepEqual(offered, [true, true, true], "full-access is always offered to ACP clients");

    // Cold reopen: the strict session stays strict; the full-access session becomes auto.
    const reopened = await launch([], { SAKURACODE_ACP_LOG: "info" });
    await reopened.connection.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    const strictLoaded = await reopened.connection.agent.request(methods.agent.session.load, { sessionId: sessionsCreated[1]!, cwd: directory, mcpServers: [] });
    const fullLoaded = await reopened.connection.agent.request(methods.agent.session.load, { sessionId: sessionsCreated[2]!, cwd: directory, mcpServers: [] });
    reopened.child.stdin.end();
    await reopened.exit;
    assert.equal(strictLoaded.modes?.currentModeId, "strict");
    assert.equal(fullLoaded.modes?.currentModeId, "auto");
  });

  it("garbage on stdin gets a JSON-RPC error, not a crash or stray output", async () => {
    const r = await launch([{ text: "x" }]);
    r.child.stdin.write("this is not json\n");
    await sleep(300);
    assertProtocolOnly(r.stdout);
    await handshake(r);
    assert.equal(r.child.exitCode, null, "still running");
  });
});
