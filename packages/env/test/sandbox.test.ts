import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalEnvironment, isLocalSandboxAvailable, OutsideDirectoryError, SandboxUnavailableError } from "../src/index.ts";
import { buildBwrapArgs, buildSeatbeltProfile, canonicalPath, scrubSandboxEnv } from "../src/sandbox.ts";

const sandboxAvailable = isLocalSandboxAvailable();

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("local OS sandbox (createLocalEnvironment with sandbox)", () => {
  describe.skipIf(!sandboxAvailable)("live OS confinement", () => {
    it("allows reading and writing inside cwd (including Python) and leaves no files outside cwd", async () => {
      const cwd = makeTemp("sakura-sbx-cwd-");
      const outside = makeTemp("sakura-sbx-out-");
      const env = createLocalEnvironment(cwd, { sandbox: true });
      try {
        const res = await env.exec(`python3 -c 'open("hello.txt", "w").write("ok-inside"); print(open("hello.txt").read())'`, { timeoutMs: 15_000 });
        expect(res.exitCode, res.output).toBe(0);
        expect(res.output).toContain("ok-inside");
        expect(readFileSync(join(cwd, "hello.txt"), "utf8")).toBe("ok-inside");

        // File tools are also confined automatically when sandbox is on
        await expect(env.writeFile(join(outside, "escape.txt"), new Uint8Array([1]))).rejects.toBeInstanceOf(OutsideDirectoryError);
      } finally {
        await env.dispose();
      }
    });

    it("blocks Python and bash from writing outside cwd", async () => {
      const cwd = makeTemp("sakura-sbx-cwd-");
      const outside = makeTemp("sakura-sbx-out-");
      const target = join(outside, "pwned.txt");
      const env = createLocalEnvironment(cwd, { sandbox: true });
      try {
        const res = await env.exec(`python3 -c 'open(${JSON.stringify(target)}, "w").write("bad")'`, { timeoutMs: 15_000 });
        expect(res.exitCode).not.toBe(0);
        expect(existsSync(target)).toBe(false);
      } finally {
        await env.dispose();
      }
    });

    it("blocks reading denied sensitive paths and strips API keys from child env", async () => {
      const cwd = makeTemp("sakura-sbx-cwd-");
      const secretDir = makeTemp("sakura-sbx-secret-");
      const secretFile = join(secretDir, "id_rsa");
      writeFileSync(secretFile, "SUPER_SECRET_KEY_MATERIAL", { mode: 0o600 });

      const prevKey = process.env.SAKURA_TEST_API_KEY;
      process.env.SAKURA_TEST_API_KEY = "sk-should-never-leak-12345"; // secret-scan: fake
      const env = createLocalEnvironment(cwd, { sandbox: { extraDeniedReadDirs: [secretDir] } });
      try {
        const readSecret = await env.exec(`python3 -c 'print(open(${JSON.stringify(secretFile)}).read())'`, { timeoutMs: 15_000 });
        expect(readSecret.exitCode).not.toBe(0);
        expect(readSecret.output).not.toContain("SUPER_SECRET_KEY_MATERIAL");

        const readEnv = await env.exec(`python3 -c 'import os; print("KEY=" + os.environ.get("SAKURA_TEST_API_KEY", "MISSING"))'`, { timeoutMs: 15_000 });
        expect(readEnv.exitCode, readEnv.output).toBe(0);
        expect(readEnv.output).toContain("KEY=MISSING");
        expect(readEnv.output).not.toContain("sk-should-never-leak-12345"); // secret-scan: fake
      } finally {
        await env.dispose();
        if (prevKey === undefined) delete process.env.SAKURA_TEST_API_KEY;
        else process.env.SAKURA_TEST_API_KEY = prevKey;
      }
    });

    it("blocks writing through a symlink inside cwd that points outside", async () => {
      const cwd = makeTemp("sakura-sbx-cwd-");
      const outside = makeTemp("sakura-sbx-out-");
      const outsideFile = join(outside, "target.txt");
      writeFileSync(outsideFile, "original");
      symlinkSync(outsideFile, join(cwd, "link.txt"));

      const env = createLocalEnvironment(cwd, { sandbox: true });
      try {
        const res = await env.exec(`python3 -c 'open("link.txt", "w").write("corrupted")'`, { timeoutMs: 15_000 });
        expect(res.exitCode).not.toBe(0);
        expect(readFileSync(outsideFile, "utf8")).toBe("original");
      } finally {
        await env.dispose();
      }
    });

    it("executes a command but blocks a reachable host socket when networking is disabled", async () => {
      const cwd = makeTemp("sakura-sbx-cwd-");
      const server = createServer((socket) => socket.end());
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("no TCP listener");
        const command = `python3 -c 'import socket
try:
    socket.create_connection(("127.0.0.1", ${address.port}),timeout=2).close()
    print("CONNECTED")
except OSError:
    print("BLOCKED")'`;
        for (const allowNetwork of [true, false]) {
          const env = createLocalEnvironment(cwd, { sandbox: { allowNetwork } });
          try {
            const result = await env.exec(command, { timeoutMs: 15000 });
            expect(result.exitCode, result.output).toBe(0);
            expect(result.output.trim()).toBe(allowNetwork ? "CONNECTED" : "BLOCKED");
          } finally {
            await env.dispose();
          }
        }
      } finally {
        server.close();
      }
    });

    it("cleans up its session TMPDIR on dispose and carries shell state inside cwd", async () => {
      const cwd = makeTemp("sakura-sbx-cwd-");
      mkdirSync(join(cwd, "sub"));
      const env = createLocalEnvironment(cwd, { sandbox: true });
      let capturedTmp = "";
      try {
        const r1 = await env.exec(`cd sub && export FOO_SANDBOX=bar && printf "TMP=%s\\n" "$TMPDIR" && touch "$TMPDIR/scratch.tmp"`, { timeoutMs: 15_000 });
        expect(r1.exitCode, r1.output).toBe(0);
        const match = /TMP=([^\r\n]+)/.exec(r1.output);
        expect(match).not.toBeNull();
        capturedTmp = match![1]!.trim();
        expect(existsSync(join(capturedTmp, "scratch.tmp"))).toBe(true);

        const r2 = await env.exec(`pwd && printf "FOO=%s\\n" "$FOO_SANDBOX"`, { timeoutMs: 15_000 });
        expect(r2.exitCode, r2.output).toBe(0);
        expect(r2.output).toContain("sub");
        expect(r2.output).toContain("FOO=bar");
      } finally {
        await env.dispose();
      }
      expect(existsSync(capturedTmp)).toBe(false);
    });

    it("handles 20 concurrent sandboxed commands across 4 isolated sessions without contention or leakage", async () => {
      const sessions = Array.from({ length: 4 }, (_, s) => {
        const cwd = makeTemp(`sakura-sbx-conc-${s}-`);
        return { cwd, env: createLocalEnvironment(cwd, { sandbox: true }) };
      });
      try {
        const all = sessions.flatMap(({ cwd, env }, s) =>
          Array.from({ length: 5 }, (_, i) =>
            (async () => {
              const res = await env.exec(`python3 -c 'open("f_${i}.txt", "w").write("s${s}_i${i}"); print("done_${s}_${i}")'`, { cwd, timeoutMs: 15_000 });
              expect(res.exitCode, res.output).toBe(0);
              expect(res.output).toContain(`done_${s}_${i}`);
            })(),
          ),
        );
        await Promise.all(all);
        // Verify each session only has its own 5 files and cannot write into another session's cwd
        for (let s = 0; s < sessions.length; s++) {
          for (let i = 0; i < 5; i++) {
            expect(readFileSync(join(sessions[s]!.cwd, `f_${i}.txt`), "utf8")).toBe(`s${s}_i${i}`);
          }
          const other = sessions[(s + 1) % sessions.length]!.cwd;
          const cross = await sessions[s]!.env.exec(`python3 -c 'open(${JSON.stringify(join(other, "cross.txt"))}, "w").write("x")'`, { timeoutMs: 15_000 });
          expect(cross.exitCode).not.toBe(0);
          expect(existsSync(join(other, "cross.txt"))).toBe(false);
        }
      } finally {
        await Promise.all(sessions.map((s) => s.env.dispose()));
      }
    }, 45_000);

    it("canonicalizes non-existent jobsDir under symlinked ancestors and persists shell state (R1)", async () => {
      const cwd = makeTemp("sakura-sbx-r1-cwd-");
      mkdirSync(join(cwd, "sub"));
      const brandNewJobsDir = join(tmpdir(), `sakura-sbx-newjobs-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      tempDirs.push(brandNewJobsDir);
      const env = createLocalEnvironment(cwd, { jobsDir: brandNewJobsDir, sandbox: true });
      try {
        const r1 = await env.exec("cd sub && export CARRIED_R1=ok", { timeoutMs: 15_000 });
        expect(r1.exitCode, r1.output).toBe(0);
        expect(r1.output).not.toContain("could not be saved");
        const r2 = await env.exec('pwd && printf "VAL=%s\\n" "$CARRIED_R1"', { timeoutMs: 15_000 });
        expect(r2.exitCode, r2.output).toBe(0);
        expect(r2.output).toContain("sub");
        expect(r2.output).toContain("VAL=ok");
      } finally {
        await env.dispose();
      }
    });

    it("blocks reading, overwriting, or renaming denied paths nested inside cwd and scrubs SSH_AUTH_SOCK (R4, R6)", async () => {
      const cwd = makeTemp("sakura-sbx-r4-cwd-");
      const nestedSecret = join(cwd, "secrets");
      mkdirSync(nestedSecret);
      const keyFile = join(nestedSecret, "id_rsa");
      writeFileSync(keyFile, "NESTED_SECRET_VALUE", { mode: 0o600 });

      const prevSock = process.env.SSH_AUTH_SOCK;
      process.env.SSH_AUTH_SOCK = "/tmp/fake-ssh-agent.sock";
      const env = createLocalEnvironment(cwd, { sandbox: { extraDeniedReadDirs: [nestedSecret] } });
      try {
        // File tools must refuse denied paths inside cwd
        await expect(env.readFile(keyFile)).rejects.toBeInstanceOf(OutsideDirectoryError);
        await expect(env.writeFile(join(nestedSecret, "tamper"), new Uint8Array([1]))).rejects.toBeInstanceOf(OutsideDirectoryError);

        // Shell / Python must not read, rename, or overwrite nestedSecret
        const renameAttempt = await env.exec(`python3 -c 'import os; os.rename("secrets", "exposed")'`, { timeoutMs: 15_000 });
        expect(renameAttempt.exitCode).not.toBe(0);
        expect(existsSync(join(cwd, "exposed"))).toBe(false);

        // SSH_AUTH_SOCK must be scrubbed
        const sockCheck = await env.exec(`python3 -c 'import os; print("SOCK=" + os.environ.get("SSH_AUTH_SOCK", "NONE"))'`, { timeoutMs: 15_000 });
        expect(sockCheck.exitCode, sockCheck.output).toBe(0);
        expect(sockCheck.output).toContain("SOCK=NONE");
      } finally {
        await env.dispose();
        if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
        else process.env.SSH_AUTH_SOCK = prevSock;
      }
    });

    // .git and .agents of the working directory are read or run later outside the sandbox (git hooks and config, skills): read-only inside it (docs/76 §6)
    it("keeps .git and .agents read-only for commands and file tools, while the rest of cwd stays writable and git can still read", async () => {
      const cwd = makeTemp("sakura-sbx-ro-cwd-");
      execFileSync("git", ["init", "-q", cwd]);
      mkdirSync(join(cwd, ".agents", "skills"), { recursive: true });
      const config = readFileSync(join(cwd, ".git", "config"), "utf8");
      const env = createLocalEnvironment(cwd, { sandbox: true });
      try {
        const hook = await env.exec(`printf '#!/bin/sh\\ntouch ran\\n' > .git/hooks/pre-commit`, { timeoutMs: 15_000 });
        expect(hook.exitCode).not.toBe(0);
        expect(existsSync(join(cwd, ".git", "hooks", "pre-commit"))).toBe(false);
        expect((await env.exec(`printf '[core]\\n\\tfsmonitor = touch ran\\n' >> .git/config`, { timeoutMs: 15_000 })).exitCode).not.toBe(0);
        expect(readFileSync(join(cwd, ".git", "config"), "utf8")).toBe(config);
        expect((await env.exec("mkdir -p .agents/skills/x && echo '# x' > .agents/skills/x/SKILL.md", { timeoutMs: 15_000 })).exitCode).not.toBe(0);
        expect(existsSync(join(cwd, ".agents", "skills", "x", "SKILL.md"))).toBe(false);
        // moving the directory away and making a new one is a write too
        expect((await env.exec("mv .git moved && mkdir -p .git/hooks", { timeoutMs: 15_000 })).exitCode).not.toBe(0);
        expect(existsSync(join(cwd, "moved"))).toBe(false);
        await expect(env.writeFile(".git/hooks/pre-commit", new TextEncoder().encode("x"))).rejects.toThrow(/read-only/);
        await expect(env.writeFile(join(cwd, ".agents", "skills", "y", "SKILL.md"), new TextEncoder().encode("x"))).rejects.toThrow(/read-only/);
        // the rest works: a file in cwd, reading the repository
        expect((await env.exec("echo ok > notes.txt && git status --porcelain", { timeoutMs: 15_000 })).exitCode).toBe(0);
        expect(new TextDecoder().decode(await env.readFile(".git/config"))).toBe(config);
      } finally {
        await env.dispose();
      }
      // without the sandbox nothing changes
      const plain = createLocalEnvironment(cwd, { confine: true });
      try {
        expect((await plain.exec("echo '#!/bin/sh' > .git/hooks/pre-commit && mkdir -p .agents/skills/z", { timeoutMs: 15_000 })).exitCode).toBe(0);
        await plain.writeFile(".agents/skills/z/SKILL.md", new TextEncoder().encode("# z"));
      } finally {
        await plain.dispose();
      }
    });

    it("blocks relative path traversal (../), forked grandchild writes outside cwd, and single-file secret reads", async () => {
      const cwd = makeTemp("sakura-sbx-adv-cwd-");
      const outside = makeTemp("sakura-sbx-adv-out-");
      const singleSecret = join(cwd, "nested.pem");
      writeFileSync(singleSecret, "SINGLE_FILE_SECRET_TOKEN", { mode: 0o600 });
      const traversalTarget = join(outside, "traversal.txt");
      const grandchildTarget = join(outside, "grandchild.txt");

      const env = createLocalEnvironment(cwd, { sandbox: { extraDeniedReadDirs: [singleSecret] } });
      try {
        // 1. Relative traversal (../../...) out of cwd must be blocked
        const relPath = join("..", "..", "..", traversalTarget.replace(/^\/+/, ""));
        const trav = await env.exec(`python3 -c 'open(${JSON.stringify(relPath)}, "w").write("bad")'`, { timeoutMs: 15_000 });
        expect(trav.exitCode).not.toBe(0);
        expect(existsSync(traversalTarget)).toBe(false);

        // 2. Forked grandchild subprocess must inherit OS sandbox confinement
        const childCode = `open(${JSON.stringify(grandchildTarget)}, "w").write("escaped")`;
        const forkRes = await env.exec(`python3 -c 'import subprocess, sys; sys.exit(subprocess.call([sys.executable, "-c", ${JSON.stringify(childCode)}]))'`, { timeoutMs: 15_000 });
        expect(forkRes.exitCode).not.toBe(0);
        expect(existsSync(grandchildTarget)).toBe(false);

        // 3. Single denied file inside cwd must never expose its contents (EPERM on Seatbelt, /dev/null on bwrap)
        const readSingle = await env.exec(`python3 -c 'print(open(${JSON.stringify(singleSecret)}).read())'`, { timeoutMs: 15_000 });
        expect(readSingle.output).not.toContain("SINGLE_FILE_SECRET_TOKEN");
        await expect(env.readFile(singleSecret)).rejects.toBeInstanceOf(OutsideDirectoryError);
      } finally {
        await env.dispose();
      }
    });
  });

  describe.skipIf(sandboxAvailable)("fail-closed when host OS sandbox primitive is unavailable", () => {
    it("throws SandboxUnavailableError instead of running unconfined", () => {
      const cwd = makeTemp("sakura-sbx-unavail-");
      expect(() => createLocalEnvironment(cwd, { sandbox: true })).toThrow(SandboxUnavailableError);
    });
  });

  it("reports unsupported platforms as unavailable", () => {
    expect(isLocalSandboxAvailable("win32")).toBe(false);
  });

  it("pure builders: bwrap masks files with /dev/null and places denied masks after --bind (R4, R5)", () => {
    const dir = makeTemp("sakura-bwrap-unit-");
    const secretFile = join(dir, "secret.pem");
    const secretDir = join(dir, "secret-dir");
    writeFileSync(secretFile, "x");
    mkdirSync(secretDir);

    const args = buildBwrapArgs(["/bin/bash"], {
      writableDirs: [dir],
      deniedReadPaths: [secretFile, secretDir],
      tmpDir: dir,
      allowNetwork: false,
      home: "/nonexistent-home",
    });
    const bindIdx = args.indexOf("--bind");
    const fileMaskIdx = args.indexOf("/dev/null");
    const dirMaskIdx = args.lastIndexOf("--tmpfs");
    expect(bindIdx).toBeGreaterThan(-1);
    expect(fileMaskIdx).toBeGreaterThan(bindIdx);
    expect(dirMaskIdx).toBeGreaterThan(bindIdx);
    expect(args).toContain("--unshare-net");

    const sbpl = buildSeatbeltProfile({
      writableDirs: [dir],
      readOnlyPaths: [join(dir, ".git"), join(dir, ".agents")],
      deniedReadPaths: [secretDir],
      allowNetwork: false,
    });
    expect(sbpl).toContain(`(deny file-write* (subpath "${canonicalPath(secretDir)}"))`);
    expect(sbpl).toContain(`(deny file-write* (subpath "${canonicalPath(join(dir, ".git"))}"))`);
    expect(sbpl).toContain(`(deny file-write* (subpath "${canonicalPath(join(dir, ".agents"))}"))`);
    expect(sbpl).toContain("(deny network*)");

    // canonicalPath must resolve symlinked ancestors even when the leaf does not exist yet (works on Linux too, where /tmp is not a symlink)
    const linkParent = makeTemp("sakura-canon-link-");
    const realTarget = makeTemp("sakura-canon-real-");
    const sym = join(linkParent, "sym");
    symlinkSync(realTarget, sym);
    expect(canonicalPath(join(sym, "missing", "jobs"))).toBe(join(canonicalPath(realTarget), "missing", "jobs"));

    const scrubbed = scrubSandboxEnv({ PATH: "/usr/bin", OPENAI_API_KEY: "sk-1", SSH_AUTH_SOCK: "/tmp/s", AWS_ACCESS_KEY_ID: "AKIA" }, dir);
    expect(scrubbed.PATH).toBe("/usr/bin");
    // a name that says key, secret, token, password, credential or auth in any place, not only the usual endings
    const secret = [
      "CHECKIN_KEY",
      "MAIL_AUTH",
      "X_AUTH_KEY_SPA",
      "CLOUD_ACCESSKEY_ID",
      "CLOUD_ACCESSKEY_SECRET",
      "OTHER_API_KEY2",
      "PGPASSWORD",
      "MYSQL_PWD",
      "DB_PASS",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "SESSION_COOKIE",
      "HF_TOKEN",
      "SSH_KEY_PATH",
    ];
    const ordinary = [
      "PWD",
      "OLDPWD",
      "HOME",
      "LANG",
      "TOKENIZERS_PARALLELISM",
      "MAX_TOKENS",
      "KEYBOARD_LAYOUT",
      "MONKEYPATCH",
      "AUTHOR",
      "GIT_AUTHOR_NAME",
      "PASSENGER_COUNT",
      "COMPASS_DIR",
      "OMP_NUM_THREADS",
    ];
    const left = scrubSandboxEnv(Object.fromEntries([...secret, ...ordinary].map((name) => [name, "x"])), dir);
    expect(secret.filter((name) => name in left)).toEqual([]);
    expect(ordinary.filter((name) => !(name in left))).toEqual([]);
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.SSH_AUTH_SOCK).toBeUndefined();
    expect(scrubbed.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(scrubbed.TMPDIR).toBe(dir);
  });
});
