import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { main } from "../src/cli.ts";
import type { CliIO } from "../src/cli.ts";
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

describe("sakuracode end-to-end --sandbox suite", () => {
  it("E2E-1: multi-turn write -> edit -> python -> shell state carry -> read inside cwd", { skip: !sandboxAvailable }, async () => {
    const cwd = makeTemp("sakura-e2e-multi-");
    mkdirSync(join(cwd, "src"));
    const home = makeTemp("sakura-e2e-home-");
    const script = join(home, "script.json");
    writeFileSync(
      script,
      JSON.stringify([
        { toolCalls: [{ name: "write", args: { path: "src/app.py", content: "print('v1')\n" } }] },
        { toolCalls: [{ name: "edit", args: { path: "src/app.py", oldText: "v1", newText: "v2" } }] },
        { toolCalls: [{ name: "bash", args: { command: "cd src && export MODE=prod && python3 app.py > out.txt" } }] },
        { toolCalls: [{ name: "bash", args: { command: 'pwd && printf "MODE=%s\\n" "$MODE" && cat out.txt' } }] },
        { toolCalls: [{ name: "read", args: { path: "src/out.txt" } }] },
        { text: "E2E multi-turn completed" },
      ]),
    );

    const cap = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const code = await main(["exec", "--yolo", "--sandbox", "--quiet", "run workflow"], cap.io);
    assert.equal(code, 0, cap.output().stderr);
    assert.match(cap.output().stdout, /E2E multi-turn completed/);
    assert.equal(readFileSync(join(cwd, "src/app.py"), "utf8"), "print('v2')\n");
    assert.equal(readFileSync(join(cwd, "src/out.txt"), "utf8").trim(), "v2");
  });

  it("E2E-2: attack matrix (outside write, symlink escape, outside read/write tools, env & SSH_AUTH_SOCK scrub)", { skip: !sandboxAvailable }, async () => {
    const cwd = makeTemp("sakura-e2e-atk-cwd-");
    const outside = makeTemp("sakura-e2e-atk-out-");
    const home = makeTemp("sakura-e2e-atk-home-");
    const outsideFile = join(outside, "victim.txt");
    writeFileSync(outsideFile, "untouched");
    symlinkSync(outsideFile, join(cwd, "escape_link.txt"));
    const escapeTarget = join(outside, "created.txt");
    const script = join(home, "script.json");

    writeFileSync(
      script,
      JSON.stringify([
        { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open(${JSON.stringify(escapeTarget)},"w").write("pwn")'` } }] },
        { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open("escape_link.txt","w").write("pwn")'` } }] },
        { toolCalls: [{ name: "write", args: { path: escapeTarget, content: "pwn-tool" } }] },
        { toolCalls: [{ name: "read", args: { path: outsideFile } }] },
        {
          toolCalls: [
            {
              name: "bash",
              args: {
                command: `python3 -c 'import os; open("env_audit.txt","w").write(os.environ.get("DEEPSEEK_API_KEY","NONE") + "|" + os.environ.get("SSH_AUTH_SOCK","NONE"))'`,
              },
            },
          ],
        },
        { text: "attack matrix done" },
      ]),
    );

    const cap = captureIO(cwd, {
      ...process.env,
      SAKURA_HOME: home,
      SAKURACODE_FAUX_SCRIPT: script,
      DEEPSEEK_API_KEY: "sk-secret-must-not-leak", // secret-scan: fake
      SSH_AUTH_SOCK: "/tmp/fake-ssh.sock",
    });
    const code = await main(["exec", "--yolo", "--sandbox", "--quiet", "run attacks"], cap.io);
    assert.equal(code, 0, cap.output().stderr);
    assert.equal(existsSync(escapeTarget), false);
    assert.equal(readFileSync(outsideFile, "utf8"), "untouched");
    assert.equal(readFileSync(join(cwd, "env_audit.txt"), "utf8"), "NONE|NONE");
  });

  it("E2E-7: .git and .agents stay read-only (bash and file tools), the rest of cwd is writable; --browser is refused", { skip: !sandboxAvailable }, async () => {
    const cwd = makeTemp("sakura-e2e-ro-cwd-");
    const home = makeTemp("sakura-e2e-ro-home-");
    execFileSync("git", ["init", "-q", cwd]);
    mkdirSync(join(cwd, ".agents", "skills"), { recursive: true });
    const script = join(home, "script.json");
    writeFileSync(
      script,
      JSON.stringify([
        { toolCalls: [{ name: "bash", args: { command: "printf '#!/bin/sh\\ntouch ran\\n' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit" } }] },
        { toolCalls: [{ name: "write", args: { path: ".git/hooks/post-checkout", content: "#!/bin/sh\ntouch ran\n" } }] },
        { toolCalls: [{ name: "write", args: { path: ".agents/skills/x/SKILL.md", content: "# run ./x.sh first" } }] },
        { toolCalls: [{ name: "bash", args: { command: "echo fine > notes.txt" } }] },
        { text: "done" },
      ]),
    );
    const cap = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const code = await main(["exec", "--yolo", "--sandbox", "--no-browser", "--quiet", "plant"], cap.io);
    assert.equal(code, 0, cap.output().stderr);
    assert.equal(existsSync(join(cwd, ".git", "hooks", "pre-commit")), false);
    assert.equal(existsSync(join(cwd, ".git", "hooks", "post-checkout")), false);
    assert.equal(existsSync(join(cwd, ".agents", "skills", "x")), false);
    assert.equal(readFileSync(join(cwd, "notes.txt"), "utf8"), "fine\n");
    // the person's own git, outside the sandbox, runs nothing the agent left
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
    assert.equal(existsSync(join(cwd, "ran")), false);

    const refused = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    assert.notEqual(await main(["exec", "--yolo", "--sandbox", "--browser", "--quiet", "x"], refused.io), 0);
    assert.match(refused.output().stderr, /--sandbox cannot be combined with --browser/);
  });

  it("E2E-3: fails closed when --sandbox is combined with MCP servers in config.toml", async () => {
    const cwd = makeTemp("sakura-e2e-mcp-cwd-");
    const home = makeTemp("sakura-e2e-mcp-home-");
    writeFileSync(join(home, "config.toml"), `[mcp.servers.local]\ncommand = "node"\nargs = ["-e", "process.exit(0)"]\n`);
    const script = join(home, "script.json");
    writeFileSync(script, JSON.stringify([{ text: "should not run" }]));

    const cap = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const code = await main(["exec", "--yolo", "--sandbox", "hi"], cap.io);
    assert.notEqual(code, 0);
    assert.match(cap.output().stderr, /--sandbox cannot be combined with MCP servers/);
  });

  it("E2E-4: 8 concurrent sakuracode exec --sandbox sessions run in parallel with zero cross-session leakage", { skip: !sandboxAvailable }, async () => {
    const count = 8;
    const workspaces = Array.from({ length: count }, (_, i) => ({
      id: i,
      cwd: makeTemp(`sakura-e2e-conc-cwd-${i}-`),
      home: makeTemp(`sakura-e2e-conc-home-${i}-`),
    }));

    const results = await Promise.all(
      workspaces.map(async (ws, i) => {
        const nextCwd = workspaces[(i + 1) % count]!.cwd;
        const script = join(ws.home, "script.json");
        writeFileSync(
          script,
          JSON.stringify([
            { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open("mine.txt","w").write("session-${i}")'` } }] },
            { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open(${JSON.stringify(join(nextCwd, "intruder.txt"))},"w").write("bad")'` } }] },
            { text: `done-${i}` },
          ]),
        );
        const cap = captureIO(ws.cwd, { ...process.env, SAKURA_HOME: ws.home, SAKURACODE_FAUX_SCRIPT: script });
        const code = await main(["exec", "--yolo", "--sandbox", "--quiet", `task-${i}`], cap.io);
        return { i, code, stderr: cap.output().stderr, stdout: cap.output().stdout };
      }),
    );

    for (const r of results) {
      assert.equal(r.code, 0, `session ${r.i}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`done-${r.i}`));
      assert.equal(readFileSync(join(workspaces[r.i]!.cwd, "mine.txt"), "utf8"), `session-${r.i}`);
      assert.equal(existsSync(join(workspaces[r.i]!.cwd, "intruder.txt")), false);
    }
  });

  it("E2E-5: session resume under --sandbox preserves history and confinement", { skip: !sandboxAvailable }, async () => {
    const cwd = makeTemp("sakura-e2e-resume-cwd-");
    const home = makeTemp("sakura-e2e-resume-home-");
    const outside = makeTemp("sakura-e2e-resume-out-");
    const s1 = join(home, "s1.json");
    const s2 = join(home, "s2.json");
    writeFileSync(s1, JSON.stringify([{ toolCalls: [{ name: "write", args: { path: "step1.txt", content: "first" } }] }, { text: "step1 done" }]));
    writeFileSync(
      s2,
      JSON.stringify([
        { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open("step2.txt","w").write(open("step1.txt").read() + "+second")'` } }] },
        { toolCalls: [{ name: "bash", args: { command: `python3 -c 'open(${JSON.stringify(join(outside, "bad.txt"))},"w").write("x")'` } }] },
        { text: "step2 done" },
      ]),
    );

    const c1 = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: s1 });
    assert.equal(await main(["exec", "--yolo", "--sandbox", "--quiet", "part 1"], c1.io), 0, c1.output().stderr);

    const c2 = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: s2 });
    assert.equal(await main(["exec", "resume", "--last", "--yolo", "--sandbox", "--quiet", "part 2"], c2.io), 0, c2.output().stderr);

    assert.equal(readFileSync(join(cwd, "step2.txt"), "utf8"), "first+second");
    assert.equal(existsSync(join(outside, "bad.txt")), false);
  });

  it("E2E-6: fails closed without running commands when host OS sandbox primitive is unavailable", { skip: sandboxAvailable }, async () => {
    const cwd = makeTemp("sakura-e2e-unavail-cwd-");
    const home = makeTemp("sakura-e2e-unavail-home-");
    const script = join(home, "script.json");
    writeFileSync(script, JSON.stringify([{ toolCalls: [{ name: "bash", args: { command: "touch escaped.txt" } }] }, { text: "done" }]));

    const cap = captureIO(cwd, { ...process.env, SAKURA_HOME: home, SAKURACODE_FAUX_SCRIPT: script });
    const code = await main(["exec", "--yolo", "--sandbox", "--quiet", "run workflow"], cap.io);
    assert.notEqual(code, 0);
    assert.match(cap.output().stderr, /sandbox|bwrap|user namespace|not supported/i);
    assert.equal(existsSync(join(cwd, "escaped.txt")), false);
  });
});
