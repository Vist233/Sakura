import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { main } from "../src/cli.ts";
import type { CliIO } from "../src/cli.ts";
import { parseConfig, resolveSettings } from "../src/config.ts";
import { isLocalSandboxAvailable } from "../src/framework.ts";

const sandboxAvailable = isLocalSandboxAvailable();

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureIO(cwd: string, env: Record<string, string | undefined>) {
  let stdout = "";
  let stderr = "";
  const out = new Writable({
    write(chunk, _enc, cb) {
      stdout += String(chunk);
      cb();
    },
  });
  const err = new Writable({
    write(chunk, _enc, cb) {
      stderr += String(chunk);
      cb();
    },
  });
  const stdin = Readable.from([]);
  return {
    io: {
      stdin: Object.assign(stdin, { fd: 0 as const }),
      stdout: Object.assign(out, { fd: 1 as const }),
      stderr: Object.assign(err, { fd: 2 as const }),
      env,
      cwd,
    } as unknown as CliIO,
    output: () => ({ stdout, stderr }),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("sakuracode --sandbox flag", () => {
  it("parses sandbox setting from config.toml and flags", () => {
    const file = parseConfig("sandbox = true\n");
    assert.equal(resolveSettings({ file, env: {} }).sandbox, true);
    assert.equal(resolveSettings({ file, env: {}, flags: { sandbox: false } }).sandbox, false);
  });

  it("refuses --sandbox combined with --ssh", async () => {
    const cwd = makeTemp("sakura-cli-sbx-");
    const home = makeTemp("sakura-cli-home-");
    const script = join(home, "script.json");
    writeFileSync(script, JSON.stringify([{ text: "hi" }]));

    const c1 = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const code1 = await main(["exec", "--yolo", "--sandbox", "--no-browser", "--ssh", "example-host", "--cwd", "/tmp", "hi"], c1.io);
    assert.notEqual(code1, 0);
    assert.match(c1.output().stderr, /--sandbox applies to this machine only/);
  });

  it("runs a real sakuracode exec --sandbox session that writes inside cwd and blocks outside writes", { skip: !sandboxAvailable }, async () => {
    const cwd = makeTemp("sakura-cli-sbx-cwd-");
    const outside = makeTemp("sakura-cli-sbx-out-");
    const home = makeTemp("sakura-cli-sbx-home-");
    const escapeTarget = join(outside, "escape.txt");
    const script = join(home, "script.json");
    writeFileSync(
      script,
      JSON.stringify([
        { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open("ok.txt","w").write("inside")'` } }] },
        { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open(${JSON.stringify(escapeTarget)},"w").write("bad")'` } }] },
        { text: "finished sandbox test" },
      ]),
    );

    const cap = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const exitCode = await main(["exec", "--yolo", "--sandbox", "--no-browser", "--quiet", "run test"], cap.io);
    assert.equal(exitCode, 0, cap.output().stderr);
    assert.equal(readFileSync(join(cwd, "ok.txt"), "utf8"), "inside");
    assert.equal(existsSync(escapeTarget), false);
  });

  it("fails closed when the host OS sandbox primitive is unavailable", { skip: sandboxAvailable }, async () => {
    const cwd = makeTemp("sakura-cli-sbx-unavail-cwd-");
    const home = makeTemp("sakura-cli-sbx-unavail-home-");
    const script = join(home, "script.json");
    writeFileSync(script, JSON.stringify([{ toolCalls: [{ name: "bash", args: { command: "touch should-not-run.txt" } }] }, { text: "done" }]));

    const cap = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const exitCode = await main(["exec", "--yolo", "--sandbox", "--no-browser", "--quiet", "run test"], cap.io);
    assert.notEqual(exitCode, 0);
    assert.match(cap.output().stderr, /sandbox|bwrap|user namespace|not supported/i);
    assert.equal(existsSync(join(cwd, "should-not-run.txt")), false);
  });
});

it("uses independent plugin defaults, file settings and flag overrides", () => {
  for (const key of ["memory", "skills"] as const) {
    assert.equal(resolveSettings({ file: parseConfig(""), env: {} })[key], true);
    const file = parseConfig(key + " = false");
    assert.equal(resolveSettings({ file, env: {} })[key], false);
    assert.equal(resolveSettings({ file, env: {}, flags: { [key]: true } })[key], true);
    assert.throws(() => parseConfig(key + ' = "false"'), /boolean|true or false/);
  }
});

it("exec applies both plugin flags over the file before writing the session", async () => {
  for (const memory of [true, false]) {
    const home = makeTemp("sakura-switch-");
    const cwd = makeTemp("sakura-work-");
    const skill = join(cwd, ".agents", "skills", "demo");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: demo\ndescription: LOCAL_WORKFLOW\n---\n");
    mkdirSync(join(home, "memory"));
    writeFileSync(join(home, "memory", "MEMORY.md"), "GLOBAL_RULE");
    writeFileSync(join(home, "config.toml"), `memory = ${!memory}\nskills = ${memory}\n`);
    const script = join(home, "script.json");
    writeFileSync(script, JSON.stringify([{ text: "ok" }]));
    const cap = captureIO(cwd, { ...process.env, HOME: home, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const result = await main(["exec", "--yolo", "--no-browser", memory ? "--memory" : "--no-memory", memory ? "--no-skills" : "--skills", "hi"], cap.io);
    assert.equal(result, 0, cap.output().stderr);
    const sessions = join(home, "sessions");
    const file = readdirSync(sessions).find((name) => name.endsWith(".jsonl"));
    assert.ok(file);
    const log = readFileSync(join(sessions, file), "utf8");
    assert.equal(log.includes("GLOBAL_RULE"), memory);
    assert.equal(log.includes("LOCAL_WORKFLOW"), !memory);
  }
});
