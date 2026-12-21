import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBwrapArgs, buildSeatbeltProfile, canonicalPath, scrubSandboxEnv } from "../src/sandbox.ts";

/** Deterministic PRNG (Mulberry32) so every fuzz failure reproduces from FUZZ_SEED. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const temps: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("sandbox invariant fuzzing (seeded)", () => {
  const seed = Number(process.env.FUZZ_SEED ?? 20261220);
  const rounds = Number(process.env.FUZZ_ROUNDS ?? 60);

  it(`preserves Seatbelt, bwrap, and env-scrub invariants across ${rounds} seeded fuzz rounds (seed=${seed})`, () => {
    const rand = mulberry32(seed);
    const root = makeTemp("sakura-sbx-fuzz-");
    const secretPrefixes = ["MY_API_KEY", "DB_PASSWORD", "SVC_TOKEN", "APP_SECRET", "AWS_ACCESS_KEY_ID", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "GH_TOKEN"];
    const safeKeys = ["PATH", "HOME", "LANG", "USER", "TERM", "PYTHONPATH", "NODE_ENV"];

    for (let r = 0; r < rounds; r++) {
      const roundDir = join(root, `r${r}`);
      const cwd = join(roundDir, rand() > 0.5 ? `dir with spaces "q"` : `work_${r}`);
      mkdirSync(cwd, { recursive: true });
      const nestedSecretDir = join(cwd, "sec_dir");
      const nestedSecretFile = join(cwd, "sec_file.key");
      mkdirSync(nestedSecretDir, { recursive: true });
      writeFileSync(nestedSecretFile, `secret-${r}`);
      const allowNetwork = rand() > 0.5;

      // 1. Seatbelt SBPL invariants: balanced parens, deny write before allow, deny both read & write on secrets AFTER allow
      const sbpl = buildSeatbeltProfile({
        writableDirs: [cwd],
        deniedReadPaths: [nestedSecretDir, nestedSecretFile],
        allowNetwork,
      });
      let depth = 0;
      for (const ch of sbpl) {
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        expect(depth).toBeGreaterThanOrEqual(0);
      }
      expect(depth).toBe(0);
      const allowCwdIdx = sbpl.indexOf("(allow file-write* (subpath");
      const denySecretWriteIdx = sbpl.lastIndexOf("(deny file-write*");
      expect(allowCwdIdx).toBeGreaterThan(-1);
      expect(denySecretWriteIdx).toBeGreaterThan(allowCwdIdx);
      if (!allowNetwork) expect(sbpl).toContain("(deny network*)");
      else expect(sbpl).not.toContain("(deny network*)");

      // 2. Linux bwrap invariants: denied masks ALWAYS appear after --bind, files use /dev/null, dirs use --tmpfs
      const bwrap = buildBwrapArgs(["/bin/bash", "script.sh"], {
        writableDirs: [cwd],
        deniedReadPaths: [nestedSecretDir, nestedSecretFile],
        tmpDir: cwd,
        allowNetwork,
        home: "/nonexistent-fuzz-home",
      });
      const lastBind = bwrap.lastIndexOf("--bind");
      const devNullIdx = bwrap.indexOf("/dev/null");
      const secretDirMaskIdx = bwrap.indexOf(canonicalPath(nestedSecretDir));
      expect(lastBind).toBeGreaterThan(-1);
      expect(devNullIdx).toBeGreaterThan(lastBind);
      expect(secretDirMaskIdx).toBeGreaterThan(lastBind);
      expect(bwrap[secretDirMaskIdx - 1]).toBe("--tmpfs");
      expect(bwrap.includes("--unshare-user")).toBe(!allowNetwork);
      expect(bwrap.includes("--unshare-net")).toBe(!allowNetwork);

      // 3. Env scrubber invariants: zero secret leakage, safe keys preserved, TMPDIR pinned
      const rawEnv: NodeJS.ProcessEnv = {};
      for (const k of safeKeys) rawEnv[k] = `safe_${r}_${k}`;
      const injectedSecrets: string[] = [];
      for (const k of secretPrefixes) {
        if (rand() > 0.25) {
          const val = `SECRET_VAL_${r}_${k}`;
          rawEnv[k] = val;
          injectedSecrets.push(val);
        }
      }
      const scrubbed = scrubSandboxEnv(rawEnv, cwd);
      const serialized = JSON.stringify(scrubbed);
      for (const secret of injectedSecrets) expect(serialized).not.toContain(secret);
      for (const k of safeKeys) expect(scrubbed[k]).toBe(`safe_${r}_${k}`);
      expect(scrubbed.TMPDIR).toBe(cwd);
    }
  });
});
