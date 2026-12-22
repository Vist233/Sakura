import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { undoLastUserMessage } from "../src/session-history.ts";
import { openAgentSession } from "../src/agent-session.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { tasksDirectory } from "../src/background-tasks.ts";
import { isLocalSandboxAvailable, projectMemoryKey } from "../src/framework.ts";
import { createRunDriver } from "../src/run-driver.ts";
import { createTranscript } from "../src/transcript.ts";
import { makeSandbox } from "./support/harness.ts";
import type { Sandbox } from "./support/harness.ts";
import { scriptedClient } from "./support/scripted-client.ts";

// a made-up token in the shape of a GitHub personal access token; it is not a real credential
const FAKE_TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36)}`;

describe("agent session", () => {
  let sandbox: Sandbox;
  beforeEach(async () => {
    sandbox = await makeSandbox();
  });
  afterEach(() => sandbox.cleanup());

  const open = (client: ReturnType<typeof scriptedClient>, redaction: boolean, name: string) =>
    openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
      provider: "scripted",
      sessionId: name,
      sessionFile: join(sandbox.directory, `${name}.jsonl`),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction,
      env: {},
      clients: { agent: client },
    });

  it("keeps the background commands of a conversation in the directory of that conversation, and a resumed session of the same id finds them there", async () => {
    const client = scriptedClient([{ toolCalls: [{ name: "bash", args: { command: "sleep 31", background: true } }] }, { text: "started" }]);
    const session = await open(client, false, "conv-0001");
    await createRunDriver(createTranscript()).run(session.agent, "start it");
    const { listJobs } = await import("../src/framework.ts");
    const mine = tasksDirectory("conv-0001");
    assert.equal(listJobs(mine).filter((job) => job.running).length, 1);
    assert.equal(listJobs(tasksDirectory("conv-0002")).length, 0, "another conversation has none");
    await session.close(); // the command is left running
    assert.equal(listJobs(mine).filter((job) => job.running).length, 1, "still there, in the same directory, for the session that is opened again");
    const { tasksCommand } = await import("../src/background-tasks.ts");
    assert.match(await tasksCommand("stop all", mine), /^Stopped 1 background task\.$/);
  });

  it("redaction is off by default: the model sees the text as typed", async () => {
    const client = scriptedClient([{ text: "ok" }]);
    const session = await open(client, false, "plain");
    await createRunDriver(createTranscript()).run(session.agent, `my token is ${FAKE_TOKEN}`);
    assert.ok(JSON.stringify(client.requests[0]!.messages).includes(FAKE_TOKEN));
    await session.close();
  });

  it("maps a level the model lacks to the nearest one above it, or its highest, without failing", async () => {
    const cases = [
      { provider: "anthropic", thinking: "max", expected: undefined },
      { provider: "anthropic", thinking: "off", expected: undefined },
      { provider: "openai", thinking: "max", expected: "high" },
      { provider: "openai", thinking: "xhigh", expected: "high" },
      { provider: "openai", thinking: "low", expected: "low" },
      { provider: "deepseek", thinking: "xhigh", expected: "xhigh" },
    ] as const;
    for (const { provider, thinking, expected } of cases) {
      const session = await openAgentSession({
        settings: { ...DEFAULT_SETTINGS, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
        provider,
        sessionId: `${provider}-${thinking}`,
        sessionFile: join(sandbox.directory, `${provider}-${thinking}.jsonl`),
        cwd: sandbox.directory,
        permissions: "full-access",
        redaction: false,
        thinking,
        env: { ANTHROPIC_API_KEY: "test-only", OPENAI_API_KEY: "test-only", DEEPSEEK_API_KEY: "test-only" },
      });
      try {
        assert.equal(session.thinking, expected, `${provider} ${thinking}`);
      } finally {
        await session.close();
      }
    }
  });

  it("redaction can be turned on: the model sees a placeholder instead of the secret", async () => {
    const client = scriptedClient([{ text: "ok" }]);
    const session = await open(client, true, "masked");
    await createRunDriver(createTranscript()).run(session.agent, `my token is ${FAKE_TOKEN}`);
    const sent = JSON.stringify(client.requests[0]!.messages);
    assert.ok(!sent.includes(FAKE_TOKEN));
    assert.match(sent, /\{\{[A-Z_]+_[0-9a-f]+\}\}/);
    await session.close();
  });

  it("asks for Markdown replies in the system prompt and gives the agent no directory restriction", async () => {
    const client = scriptedClient([{ text: "ok" }]);
    const session = await open(client, false, "prompt");
    await createRunDriver(createTranscript()).run(session.agent, "hi");
    assert.match(client.requests[0]!.system, /Write your replies in Markdown/);
    assert.ok(
      client.requests[0]!.tools.map((tool) => tool.name)
        .sort()
        .join() === "agent_stop,agent_view,bash,delegate,edit,read,write",
    );
    await session.close();
  });

  it("a foreground command is interrupted after 15 minutes, and the bash tool tells the model so", async () => {
    const client = scriptedClient([{ text: "ok" }]);
    const session = await open(client, false, "bash-limit");
    await createRunDriver(createTranscript()).run(session.agent, "hi");
    const bash = client.requests[0]!.tools.find((tool) => tool.name === "bash")!;
    assert.match(bash.description, /still running after 900 seconds/);
    assert.doesNotMatch(bash.description, /600/);
    await session.close();
  });

  it("read-only exposes only the read tool", async () => {
    const client = scriptedClient([{ text: "ok" }]);
    const session = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
      provider: "scripted",
      sessionId: "ro",
      sessionFile: join(sandbox.directory, "ro.jsonl"),
      cwd: sandbox.directory,
      permissions: "read-only",
      redaction: false,
      env: {},
      clients: { agent: client, reviewer: scriptedClient([]) },
    });
    await createRunDriver(createTranscript()).run(session.agent, "hi");
    assert.deepEqual(
      client.requests[0]!.tools.map((tool) => tool.name),
      ["read"],
    );
    await session.close();
  });

  it("reports retries from the configured model when review is disabled", async (context) => {
    let calls = 0;
    context.mock.method(globalThis, "fetch", async () => {
      if (++calls === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }) });
      const done = JSON.stringify({ choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }] });
      return new Response(`data: ${done}\n\ndata: [DONE]\n\n`);
    });
    const notices: string[] = [];
    const session = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
      provider: "deepseek",
      sessionId: "retry",
      sessionFile: join(sandbox.directory, "retry.jsonl"),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction: false,
      env: { DEEPSEEK_API_KEY: "test-only" },
      onRetry: (notice) => notices.push(notice),
    });
    try {
      assert.equal((await session.agent.run("continue").result).reason, "done");
      assert.equal(calls, 2);
      assert.equal(notices.length, 1);
      assert.match(notices[0]!, /response_headers.*ECONNRESET/);
    } finally {
      await session.close();
    }
  });

  it("loads the project MEMORY.md by default and skips it when memory is disabled", async () => {
    const sakuraHome = join(sandbox.directory, ".sakura-home");
    const memoryDir = join(sakuraHome, "projects", projectMemoryKey(sandbox.directory), "memory");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, "MEMORY.md"), "- remember: run check before release\n");

    const enabledClient = scriptedClient([{ text: "ok" }]);
    const enabled = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
      provider: "scripted",
      sessionId: "mem-on",
      sessionFile: join(sandbox.directory, "mem-on.jsonl"),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction: false,
      env: { SAKURA_HOME: sakuraHome },
      clients: { agent: enabledClient, reviewer: scriptedClient([]) },
    });
    try {
      await createRunDriver(createTranscript()).run(enabled.agent, "hi");
      const first = enabledClient.requests[0]!.messages[0]!;
      const text = first.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      assert.match(text, /remember: run check before release/);
    } finally {
      await enabled.close();
    }

    const disabledClient = scriptedClient([{ text: "ok" }]);
    const disabled = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, memory: false, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
      provider: "scripted",
      sessionId: "mem-off",
      sessionFile: join(sandbox.directory, "mem-off.jsonl"),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction: false,
      env: { SAKURA_HOME: sakuraHome },
      clients: { agent: disabledClient, reviewer: scriptedClient([]) },
    });
    try {
      await createRunDriver(createTranscript()).run(disabled.agent, "hi");
      const allText = disabledClient.requests[0]!.messages.flatMap((m) => m.content)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      assert.doesNotMatch(allText, /remember: run check before release/);
    } finally {
      await disabled.close();
    }
  });

  it("loads project, ~/.sakura/skills, and ~/.agents/skills SKILL.md indexes with proper priority and skips them when skills are disabled", async () => {
    const fakeHome = join(sandbox.directory, "fake-home");
    const sakuraHome = join(fakeHome, ".sakura");
    const projectSkillDir = join(sandbox.directory, ".agents", "skills", "repo-demo");
    const sakuraSkillDir = join(sakuraHome, "skills", "user-demo");
    const globalSkillDir = join(fakeHome, ".agents", "skills", "global-demo");
    const shadowedGlobalDir = join(fakeHome, ".agents", "skills", "user-demo");
    mkdirSync(projectSkillDir, { recursive: true });
    mkdirSync(sakuraSkillDir, { recursive: true });
    mkdirSync(globalSkillDir, { recursive: true });
    mkdirSync(shadowedGlobalDir, { recursive: true });
    writeFileSync(join(projectSkillDir, "SKILL.md"), "---\nname: repo-demo\ndescription: Repo workflow\n---\nBODY_HIDDEN\n");
    writeFileSync(join(sakuraSkillDir, "SKILL.md"), "---\nname: user-demo\ndescription: Sakura helper\n---\n");
    writeFileSync(join(globalSkillDir, "SKILL.md"), "---\nname: global-demo\ndescription: Cross-agent standard skill\n---\n");
    writeFileSync(join(shadowedGlobalDir, "SKILL.md"), "---\nname: user-demo\ndescription: Shadowed global helper\n---\n");

    const enabledClient = scriptedClient([{ text: "ok" }]);
    const enabled = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
      provider: "scripted",
      sessionId: "skills-on",
      sessionFile: join(sandbox.directory, "skills-on.jsonl"),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction: false,
      env: { HOME: fakeHome, SAKURA_HOME: sakuraHome },
      clients: { agent: enabledClient, reviewer: scriptedClient([]) },
    });
    try {
      await createRunDriver(createTranscript()).run(enabled.agent, "hi");
      const allText = enabledClient.requests[0]!.messages.flatMap((m) => m.content)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      assert.match(allText, /repo-demo: Repo workflow/);
      assert.match(allText, /user-demo: Sakura helper/);
      assert.match(allText, /global-demo: Cross-agent standard skill/);
      assert.doesNotMatch(allText, /Shadowed global helper/);
      assert.doesNotMatch(allText, /BODY_HIDDEN/);
    } finally {
      await enabled.close();
    }

    const disabledClient = scriptedClient([{ text: "ok" }]);
    const disabled = await openAgentSession({
      settings: { ...DEFAULT_SETTINGS, skills: false, browser: false }, // what these tests count is the built-in tools, whether or not the optional browser package is installed here
      provider: "scripted",
      sessionId: "skills-off",
      sessionFile: join(sandbox.directory, "skills-off.jsonl"),
      cwd: sandbox.directory,
      permissions: "full-access",
      redaction: false,
      env: { HOME: fakeHome, SAKURA_HOME: sakuraHome },
      clients: { agent: disabledClient, reviewer: scriptedClient([]) },
    });
    try {
      await createRunDriver(createTranscript()).run(disabled.agent, "hi");
      const allText = disabledClient.requests[0]!.messages.flatMap((m) => m.content)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      assert.doesNotMatch(allText, /repo-demo: Repo workflow/);
      assert.doesNotMatch(allText, /global-demo: Cross-agent standard skill/);
    } finally {
      await disabled.close();
    }
  });
});

describe("plugin settings across session resumes", () => {
  for (const confined of [false, true]) {
    it(`refreshes project memory and skills on resume (sandbox=${confined})`, { skip: confined && !isLocalSandboxAvailable() }, async () => {
      const area = await makeSandbox();
      const home = area.directory;
      const cwd = join(home, "project");
      const root = join(home, ".sakura");
      const projectDir = join(root, "projects", projectMemoryKey(cwd), "memory");
      function put(dir: string, name: string, content: string) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      put(projectDir, "MEMORY.md", "PROJECT_NOTE");
      put(join(root, "memory"), "MEMORY.md", "GLOBAL_NOTE");
      for (const [base, name] of [
        [join(cwd, ".agents"), "local-demo"],
        [root, "home-demo"],
      ] as const)
        put(join(base, "skills", name), "SKILL.md", `---\nname: ${name}\ndescription: ${name} workflow\n---\n`);
      async function ask(memory: boolean, skills: boolean, sandbox: boolean, undo = false) {
        const client = scriptedClient([{ text: "ok" }, { text: "done" }]);
        const session = await openAgentSession({
          settings: { ...DEFAULT_SETTINGS, browser: false, memory, skills, sandbox },
          provider: "scripted",
          sessionId: "resume",
          sessionFile: join(home, "resume.jsonl"),
          cwd,
          permissions: "full-access",
          redaction: false,
          env: { HOME: home, SAKURA_HOME: root },
          clients: { agent: client, reviewer: scriptedClient([]) },
        });
        try {
          await createRunDriver(createTranscript()).run(session.agent, "hi");
          if (undo) {
            await undoLastUserMessage(session.agent);
            await undoLastUserMessage(session.agent);
            await createRunDriver(createTranscript()).run(session.agent, "again");
          }
          return client.requests
            .at(-1)!
            .messages.map((m) => m.content.map((p) => (p.type === "text" ? p.text : "")).join(""))
            .join("\n");
        } finally {
          await session.close();
        }
      }
      try {
        const first = await ask(true, true, false);
        assert.match(first, /GLOBAL_NOTE[\s\S]*PROJECT_NOTE/);
        assert.match(first, /home-demo workflow/);
        const next = await ask(true, true, confined, true);
        assert.equal(next.includes("GLOBAL_NOTE"), !confined);
        assert.equal(next.includes("home-demo workflow"), !confined);
        assert.match(next, /local-demo workflow/);
        assert.equal(next.split("PROJECT_NOTE").length, 2);
        const skillsOnly = await ask(false, true, confined);
        assert.doesNotMatch(skillsOnly, /PROJECT_NOTE|GLOBAL_NOTE/);
        assert.match(skillsOnly, /local-demo workflow/);
        const memoryOnly = await ask(true, false, confined);
        assert.match(memoryOnly, /PROJECT_NOTE/);
        assert.doesNotMatch(memoryOnly, /local-demo workflow|home-demo workflow/);
        assert.doesNotMatch(await ask(false, false, false, true), /PROJECT_NOTE|GLOBAL_NOTE|local-demo workflow|home-demo workflow/);
      } finally {
        await area.cleanup();
      }
    });
  }
});

describe("the memory of a project reached through a link", () => {
  it("memory an older version kept under the linked path's key is moved once to the real path's key; one already there is never replaced", async () => {
    const area = await makeSandbox();
    try {
      const home = area.directory;
      const root = join(home, ".sakura");
      const real = join(home, "real-project");
      mkdirSync(real, { recursive: true });
      const linked = join(home, "linked-project");
      symlinkSync(real, linked);
      const keyDir = (key: string) => join(root, "projects", key, "memory");
      const old = keyDir(projectMemoryKey(linked, { links: "kept" }));
      mkdirSync(old, { recursive: true });
      writeFileSync(join(old, "MEMORY.md"), "KEPT_UNDER_THE_LINK");
      const ask = async (cwd: string) => {
        const client = scriptedClient([{ text: "ok" }]);
        const session = await openAgentSession({
          settings: { ...DEFAULT_SETTINGS, browser: false, memory: true, skills: false },
          provider: "scripted",
          sessionId: `s-${Math.random()}`,
          sessionFile: join(home, `${Math.random()}.jsonl`),
          cwd,
          permissions: "full-access",
          redaction: false,
          env: { HOME: home, SAKURA_HOME: root },
          clients: { agent: client, reviewer: scriptedClient([]) },
        });
        try {
          await createRunDriver(createTranscript()).run(session.agent, "hi");
          return JSON.stringify(client.requests.at(-1)!.messages);
        } finally {
          await session.close();
        }
      };
      assert.match(await ask(linked), /KEPT_UNDER_THE_LINK/, "found through the link");
      assert.match(await ask(real), /KEPT_UNDER_THE_LINK/, "and through the real path: one memory");
      // a memory under the real key is never replaced by one left under a link
      mkdirSync(old, { recursive: true });
      writeFileSync(join(old, "MEMORY.md"), "AN_OLD_COPY");
      const now = await ask(linked);
      assert.match(now, /KEPT_UNDER_THE_LINK/);
      assert.doesNotMatch(now, /AN_OLD_COPY/);
    } finally {
      await area.cleanup();
    }
  });
});
