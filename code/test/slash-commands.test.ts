import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COMMANDS, complete, findCommand, helpMarkdown, parseSlash } from "../src/slash-commands.ts";
import type { CommandHost } from "../src/slash-commands.ts";

function recordingHost(): { host: CommandHost; calls: string[] } {
  const calls: string[] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args.map((arg) => String(arg))].join(" "));
    };
  const host = {
    print: record("print"),
    fail: record("fail"),
    help: () => "HELP",
    status: async () => "STATUS",
    models: async () => record("models")(),
    switchModel: async (...args: unknown[]) => record("switchModel")(...args),
    thinking: async (...args: unknown[]) => record("thinking")(...args),
    permissions: record("permissions"),
    redaction: async (...args: unknown[]) => record("redaction")(...args),
    compact: async () => record("compact")(),
    newSession: async () => record("newSession")(),
    clearScreen: async () => record("clearScreen")(),
    resume: async (...args: unknown[]) => record("resume")(...args),
    fork: async () => record("fork")(),
    undo: async () => record("undo")(),
    rename: async (...args: unknown[]) => record("rename")(...args),
    runPrompt: record("runPrompt"),
    diff: async () => record("diff")(),
    goal: async (...args: unknown[]) => record("goal")(...args),
    mcp: async () => record("mcp")(),
    tasks: async (...args: unknown[]) => `TASKS ${JSON.stringify(args)}`,
    schedule: record("schedule"),
    exit: record("exit"),
  } satisfies CommandHost;
  return { host, calls };
}

const run = async (line: string) => {
  const { host, calls } = recordingHost();
  const parsed = parseSlash(line)!;
  await findCommand(parsed.name)!.run(parsed.args, host);
  return calls;
};

describe("slash commands", () => {
  it("passes /loop and /in on with their arguments, also while the agent works", async () => {
    assert.deepEqual(await run("/loop 5m check the build"), ["schedule loop 5m check the build"]);
    assert.deepEqual(await run("/in 20m look at it"), ["schedule in 20m look at it"]);
    assert.deepEqual(await run("/loop"), ["schedule loop "]);
    assert.equal(findCommand("loop")?.duringRun, true);
    assert.equal(findCommand("in")?.duringRun, true);
  });

  it("parses commands but not paths", () => {
    assert.deepEqual(parseSlash("/model deepseek"), { name: "model", args: "deepseek" });
    assert.deepEqual(parseSlash("/Status"), { name: "status", args: "" });
    assert.equal(parseSlash("/usr/bin/env is here"), undefined);
    assert.equal(parseSlash("hello /model"), undefined);
    assert.equal(parseSlash("/"), undefined);
  });

  it("finds commands by alias", () => {
    assert.equal(findCommand("quit")?.name, "exit");
    assert.equal(findCommand("approvals")?.name, "permissions");
    assert.equal(findCommand("nope"), undefined);
  });

  it("completes by prefix and stops at a space", () => {
    assert.deepEqual(
      complete("/re")
        .map((command) => command.name)
        .sort(),
      ["redaction", "rename", "resume", "review"],
    );
    assert.deepEqual(complete("/model x"), []);
    assert.deepEqual(complete("hello"), []);
    assert.equal(complete("/").length, COMMANDS.length);
  });

  it("puts the command that was typed in full first, before longer names", () => {
    for (const command of COMMANDS) assert.equal(complete(`/${command.name}`)[0]?.name, command.name);
  });

  it("every command has a unique name and a usage that starts with its name", () => {
    const names = COMMANDS.flatMap((command) => [command.name, ...(command.aliases ?? [])]);
    assert.equal(new Set(names).size, names.length);
    for (const command of COMMANDS) assert.ok(command.usage.startsWith(`/${command.name}`));
  });

  it("routes arguments to the host", async () => {
    assert.deepEqual(await run("/model"), ["models"]);
    assert.deepEqual(await run("/model deepseek"), ["switchModel deepseek undefined"]);
    assert.deepEqual(await run("/model opencode/deepseek-v4.1-flash"), ["switchModel opencode deepseek-v4.1-flash"]);
    assert.deepEqual(await run("/model opencode deepseek-v4.1-flash"), ["switchModel opencode deepseek-v4.1-flash"]);
    assert.deepEqual(await run("/model commandcode deepseek/deepseek-v4.1-flash"), ["switchModel commandcode deepseek/deepseek-v4.1-flash"]);
    assert.deepEqual(await run("/model commandcode/deepseek/deepseek-v4.1-flash"), ["switchModel commandcode deepseek/deepseek-v4.1-flash"]);
    assert.deepEqual(await run("/permissions strict"), ["permissions strict"]);
    assert.deepEqual(await run("/thinking"), ["thinking undefined"]);
    assert.deepEqual(await run("/thinking off"), ["thinking off"]);
    assert.deepEqual(await run("/permissions"), ["permissions undefined"]);
    assert.deepEqual(await run("/redaction on"), ["redaction on"]);
    assert.deepEqual(await run("/redaction maybe"), ["fail Usage: /redaction [on|off]"]);
    assert.deepEqual(await run("/resume abc"), ["resume abc"]);
    assert.deepEqual(await run("/goal make tests pass"), ["goal make tests pass"]);
    assert.deepEqual(await run("/compact"), ["compact"]);
    assert.deepEqual(await run("/rename my topic"), ["rename my topic"]);
    assert.deepEqual(await run("/rename"), ["fail Usage: /rename <name>"]);
    assert.deepEqual(await run("/quit"), ["exit"]);
  });

  it("/init and /review start a run with a prompt", async () => {
    const [init] = await run("/init");
    assert.match(init!, /^runPrompt \[\/init\] Create an AGENTS\.md/);
    const [review] = await run("/review error handling");
    assert.match(review!, /git diff/);
    assert.match(review!, /Focus of this review: error handling/);
  });

  it("help lists every command", () => {
    const help = helpMarkdown();
    for (const command of COMMANDS) assert.ok(help.includes(`/${command.name}`));
  });
});

describe("/tasks", () => {
  it("shows what the host says, and hands over what was typed after it, also while the agent works", async () => {
    assert.deepEqual(await run("/tasks"), ['print TASKS [""]']);
    assert.deepEqual(await run("/tasks stop 2"), ['print TASKS ["stop 2"]']);
    assert.equal(findCommand("tasks")?.duringRun, true);
  });
});

describe("exact details of the commands", () => {
  it("the commands that only show something work while the agent works, and the ones that change the session do not", () => {
    const during = COMMANDS.filter((command) => command.duringRun === true)
      .map((command) => command.name)
      .sort();
    assert.deepEqual(during, ["diff", "exit", "goal", "help", "in", "loop", "mcp", "schedule", "status", "tasks"].filter((name) => findCommand(name)?.duringRun === true).sort());
    for (const name of ["help", "status", "diff", "mcp", "exit", "tasks", "loop", "in"]) assert.equal(findCommand(name)?.duringRun, true, name);
    for (const name of ["model", "thinking", "compact", "new", "resume", "fork", "undo", "permissions"]) assert.notEqual(findCommand(name)?.duringRun, true, name);
  });

  it("/model: a name alone, a name and a model after a space or a slash, and nothing shows the list", async () => {
    assert.deepEqual(await run("/model"), ["models"]);
    assert.deepEqual(await run("/model deepseek"), ["switchModel deepseek undefined"]);
    assert.deepEqual(await run("/model deepseek flash"), ["switchModel deepseek flash"]);
    assert.deepEqual(await run("/model deepseek/flash-2"), ["switchModel deepseek flash-2"]);
    assert.deepEqual(await run("/model deepseek/"), ["switchModel deepseek undefined"]);
    assert.deepEqual(await run("/model /flash"), ["switchModel  flash"]);
  });

  it("completion: only a word that starts with a slash and has no space in it, and only commands that start with it", () => {
    assert.deepEqual(complete("/").length, COMMANDS.length);
    assert.deepEqual(
      complete("/mo").map((command) => command.name),
      ["model"],
    );
    assert.deepEqual(
      complete("/MO").map((command) => command.name),
      ["model"],
    );
    assert.deepEqual(complete("/model "), []);
    assert.deepEqual(complete("/model x"), []);
    assert.deepEqual(complete("model"), []);
    assert.deepEqual(complete(""), []);
  });
});
