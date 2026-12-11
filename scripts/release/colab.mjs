#!/usr/bin/env node
// The release run on a Colab machine (Linux, bash 5, a second machine): the heavy and the timing tests that this Mac cannot run reliably under load, and the
// real CLI over a real sshd. Needs the `colab` command (Colab CLI) logged in. The Colab CLI is flaky on long calls: every call is short and is tried again.
//   node scripts/release/colab.mjs [--keep] [--session NAME] [--run "<command in /content/repo>"]   (--run: after the install, only this command, to look at one thing on Linux)
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { keep: { type: "boolean" }, session: { type: "string", default: "sakura-release" }, run: { type: "string" } } });
const session = values.session;
const work = mkdtempSync(join(tmpdir(), "colab-release-"));
const sh = (command, args, timeout = 240_000) => spawnSync(command, args, { encoding: "utf8", timeout, env: { ...process.env, COPYFILE_DISABLE: "1" } });
const ESCAPE = String.fromCharCode(27);
const clean = (text) =>
  text
    .split(ESCAPE)
    .map((part, index) => (index === 0 ? part : part.replace(/^\[[0-9;]*m/, "")))
    .join("")
    .split("\n")
    .filter((line) => !line.startsWith("[colab]"))
    .join("\n");
/** A short call to the Colab machine, tried again when the CLI itself fails (a traceback of the CLI is not the answer of the machine). */
function remote(python, timeout = 200) {
  const file = join(work, `call-${Math.random().toString(36).slice(2)}.py`);
  writeFileSync(file, python);
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = sh("colab", ["exec", "-s", session, "-f", file, "--timeout", String(timeout)], (timeout + 60) * 1000);
    const text = clean(`${result.stdout}${result.stderr}`);
    if (!/Traceback \(most recent call last\)|SSLError|HTTPSConnectionPool/.test(text)) return text;
    spawnSync("sleep", ["4"]);
  }
  throw new Error("the Colab CLI failed four times in a row");
}
const python = (command) => `import subprocess\nr = subprocess.run(${JSON.stringify(command)}, shell=True, capture_output=True, text=True, timeout=900)\nprint((r.stdout + r.stderr)[-6000:])\n`;

/** A step that may take many minutes: it runs on the Colab machine apart from the call, and the calls that follow are short (the Colab CLI fails on a call that lasts for minutes). */
function runStep(command) {
  remote(python("rm -f /content/step.exit /content/step.out"));
  remote(`import subprocess\nsubprocess.Popen(${JSON.stringify(`(${command}) > /content/step.out 2>&1; echo $? > /content/step.exit`)}, shell=True, start_new_session=True)\nprint("started")\n`);
  for (let waited = 0; waited < 3000; waited += 15) {
    spawnSync("sleep", ["15"]);
    if (/^\d+$/.test(remote(python("cat /content/step.exit 2>/dev/null")).trim())) break;
  }
  return remote(python("cat /content/step.out"));
}

console.log(`session ${session}`);
const known = clean(sh("colab", ["sessions"]).stdout);
if (!known.includes(`[${session}]`)) console.log(clean(`${sh("colab", ["new", "-s", session]).stdout}`) || "new session");

// what goes up: the files of the repository that matter (tracked and new, not ignored), as one archive
const files = sh("git", ["ls-files", "-co", "--exclude-standard", "packages", "sdk", "code", "scripts", "package.json", "tsconfig.json", "vitest.config.ts", "biome.json"]).stdout;
writeFileSync(join(work, "files.txt"), files);
const archive = join(work, "repo.tgz");
if (sh("tar", ["-czf", archive, "-T", join(work, "files.txt")]).status !== 0) throw new Error("could not make the archive");
for (let attempt = 0; attempt < 4; attempt++) {
  sh("colab", ["upload", "-s", session, archive, "/content/repo.tgz"]);
  if (remote(python("ls -la /content/repo.tgz | awk '{print $5}'")).trim().match(/^\d+$/)) break;
}

// the browser package is a fixed-version dependency of sakuracode, and the version of this tree may not be on the registry yet (it is published first, by the owner): it goes up from
// the sibling repository, packed, and the install in code/ takes it from there
const toolsDirectory = join(process.cwd(), "..", "agent-tools");
const packed = spawnSync("npm", ["pack", "--pack-destination", work], { cwd: toolsDirectory, encoding: "utf8" }).stdout.trim().split("\n").at(-1);
if (!packed) throw new Error("could not pack ../agent-tools (the browser package)");
for (let attempt = 0; attempt < 4; attempt++) {
  sh("colab", ["upload", "-s", session, join(work, packed), "/content/tools.tgz"]);
  if (remote(python("ls -la /content/tools.tgz | awk '{print $5}'")).trim().match(/^\d+$/)) break;
}

const steps = [
  [
    "unpack and install",
    'rm -rf /content/repo && mkdir /content/repo && cd /content/repo && tar xzf ../repo.tgz 2>/dev/null; npm install --no-audit --no-fund 2>&1 | tail -1; (cd code && rm -f package-lock.json && sed -i \'s#"sakura-agent-tools": "[^"]*"#"sakura-agent-tools": "file:/content/tools.tgz"#\' package.json && npm install --no-audit --no-fund 2>&1 | tail -1)',
  ],
  [
    "env, tools and kernel tests",
    "cd /content/repo && npx vitest run packages/env packages/plugins/tools packages/kernel packages/session packages/llm 2>&1 | sed 's/\\x1b\\[[0-9;]*m//g' | grep -E '×|FAIL|Tests |Test Files' | head -20",
  ],
  [
    "speed and memory on Linux (the measurements are printed)",
    "cd /content/repo && PERF=1 PERF_REPORT=1 npx vitest run --project perf --reporter=verbose 2>&1 | sed 's/\\x1b\\[[0-9;]*m//g' | grep -E 'PERF|×|FAIL|Tests |AssertionError|expected' | head -30",
  ],
  [
    "long fuzz and differential, two seeds",
    "cd /content/repo && for s in 21 22; do FUZZ_SEED=$s FUZZ_ROUNDS=30 npx vitest run packages/env/test/shell/fuzz.test.ts packages/env/test/shell/differential.test.ts 2>&1 | sed 's/\\x1b\\[[0-9;]*m//g' | grep -E '×|Tests ' | head -5; done",
  ],
  [
    "the real CLI over a real sshd (a scripted model)",
    `cd /content/repo/code && mkdir -p ~/.ssh && chmod 700 ~/.ssh && { [ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519; } && cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && printf 'Host localhost\\n  Port 2222\\n  StrictHostKeyChecking no\\n  UserKnownHostsFile /dev/null\\n' > ~/.ssh/config && chmod 600 ~/.ssh/config && ssh -o BatchMode=yes localhost 'echo ssh-ok' && echo '[{"toolCalls":[{"name":"bash","args":{"command":"mkdir -p /tmp/sshwork && cd /tmp/sshwork && export CARRIED=yes"}}]},{"toolCalls":[{"name":"bash","args":{"command":"pwd; echo $CARRIED"}}]},{"toolCalls":[{"name":"bash","args":{"command":"sleep 6; echo finished-over-ssh > /tmp/ssh-bg-done.txt","background":true}}]},{"text":"done"}]' > /tmp/ssh-script.json && rm -f /tmp/ssh-bg-done.txt && SAKURA_HOME=/tmp/sk-home SAKURACODE_FAUX_SCRIPT=/tmp/ssh-script.json BROWSER_USE_HEADLESS=1 node --disable-warning=ExperimentalWarning bin/sakuracode.mjs exec --yolo --ssh localhost --cwd /tmp --json go 2>/tmp/ssh-err.txt | grep tool_end | sed -n 2p | cut -c1-200; echo "at exit: $(test -f /tmp/ssh-bg-done.txt && echo exists || echo missing)"; sleep 8; echo "later: $(cat /tmp/ssh-bg-done.txt 2>&1)"`,
  ],
];
let failed = false;
for (const [name, command] of values.run ? [steps[0], ["custom", `cd /content/repo && ${values.run}`]] : steps) {
  console.log(`\n== ${name}`);
  const out = runStep(command);
  console.log(out.trim());
  if (/× |FAIL|Error:|missing\n.*later: cat/.test(out) && !/Tests +\d+ passed/.test(out) && name !== "unpack and install") failed = true;
  if (name.startsWith("the real CLI") && !(out.includes("later: finished-over-ssh") && out.includes("at exit: missing"))) failed = true;
}
if (!values.keep) sh("colab", ["stop", "-s", session]);
console.log(failed ? "\nCOLAB: FAILED" : "\nCOLAB: passed");
process.exit(failed ? 1 : 0);
