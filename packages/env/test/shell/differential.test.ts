// The new shell against two references that are not our new code: the persistent shell it replaces, and one bash running the whole script. For the things both
// carry (directory, exported variables, functions) every command must give the same exit code and the same output.
// Kind of test: simulated world (real bash). Seeded: FUZZ_SEED, FUZZ_ROUNDS, FUZZ_STEPS.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localShellTransport } from "../../src/shell-child.ts";
import { createShellSession } from "../../src/shell-session.ts";
import { generate, MACHINES, makeShell, random } from "./support.ts";

const SEED = Number(process.env.FUZZ_SEED ?? 1);
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 6);
const STEPS = Number(process.env.FUZZ_STEPS ?? 12);

const dirs: string[] = [];
/** A fresh working directory with the same few directories in it: each reference starts from the same world, and no two of them share one. */
async function world(): Promise<string> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "shell-diff-")));
  dirs.push(parent);
  const dir = join(parent, "w"); // the same name in every world: a command that prints its directory's name must print the same
  await mkdir(join(dir, "d0", "inner"), { recursive: true });
  await mkdir(join(dir, "d1"));
  await mkdir(join(dir, "d2"));
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Bash names its own script and line in an error ("script.sh: line 12: f2: command not found"): where it ran is not what is compared. */
const plain = (text: string): string => text.replace(/^(?:(?:[^\n]*?: )?line \d+: |bash: )/gm, "");
const same = (a: { exitCode: number | null; output: string }) => ({ exitCode: a.exitCode, output: plain(a.output) });

/** The whole script in one bash: each command, then a marker with its exit status. */
function oneBash(commands: string[], dir: string): Array<{ exitCode: number; output: string }> {
  const script = `exec 2>&1\n${commands.map((command, i) => `${command}\n__m=$?; printf '\\n__MARK_${i}_%d__\\n' $__m`).join("\n")}`;
  const text = execFileSync("/bin/bash", ["-c", script], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
  const results: Array<{ exitCode: number; output: string }> = [];
  let rest = text;
  for (let i = 0; i < commands.length; i++) {
    const match = new RegExp(`\\n__MARK_${i}_(\\d+)__\\n`).exec(rest)!;
    results.push({ exitCode: Number(match[1]), output: rest.slice(0, match.index) });
    rest = rest.slice(match.index + match[0].length);
  }
  return results;
}

describe.each(MACHINES)("the new shell carries state as the references do, on the %s machine", (kind) => {
  for (let round = 0; round < ROUNDS; round++) {
    it(`seed ${SEED}, round ${round}`, async () => {
      const commands = generate(random(SEED * 1000 + round), STEPS);
      const [mineDir, oldDir, wholeDir] = [await world(), await world(), await world()] as [string, string, string];
      const shell = makeShell(kind, { cwd: mineDir, jobsDir: join(mineDir, ".jobs") });
      const old = createShellSession(localShellTransport(), { cwd: oldDir });
      const mine: Array<{ exitCode: number | null; output: string }> = [];
      const before: Array<{ exitCode: number | null; output: string }> = [];
      try {
        for (const command of commands) {
          const result = await shell.exec(command, {});
          mine.push({ exitCode: result.exitCode, output: result.output });
          const reference = await old.run(command, {});
          before.push({ exitCode: reference.exitCode, output: reference.output });
        }
      } finally {
        await shell.dispose();
        await old.close();
      }
      const whole = oneBash(commands, wholeDir);
      for (let i = 0; i < commands.length; i++) {
        const where = `command ${i}: ${JSON.stringify(commands[i])}`;
        expect(same(mine[i]!), `against the persistent shell, ${where}`).toEqual(same(before[i]!));
        expect(same(mine[i]!), `against one bash, ${where}`).toEqual(same(whole[i]!));
      }
    }, 60_000);
  }
});
