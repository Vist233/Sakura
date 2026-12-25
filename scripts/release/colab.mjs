#!/usr/bin/env node
// The release run on a Colab machine (Linux, bash 5, a second machine): the heavy and the timing tests that this Mac cannot run reliably under load, and the
// real CLI over a real sshd. Needs the `colab` command (Colab CLI) logged in. The Colab CLI is flaky on long calls: every call is short and is tried again.
//   node scripts/release/colab.mjs --tier release     a whole tier of scripts/tiers.mjs (dev, commit, release) on 8 cores, as a normal user, on the tree as it is
//                                                      here: what is not committed is committed in the copy, so that red on base has something to compare
//   node scripts/release/colab.mjs [--keep] [--session NAME] [--run "<command in /content/repo>"]   (--run: after the install, only this command, to look at one thing on Linux)
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { keep: { type: "boolean" }, session: { type: "string", default: "sakura-release" }, run: { type: "string" }, tier: { type: "string" } } });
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

/** A file of the Colab machine, "" when it is not there. By download: a call of `exec` can hang while the machine is busy, and the result of a finished run was lost that way. */
function fetched(path) {
  const to = join(work, `fetched-${Math.random().toString(36).slice(2)}`);
  sh("colab", ["download", "-s", session, path, to], 60_000);
  return existsSync(to) ? readFileSync(to, "utf8") : "";
}

/** A step that may take many minutes: it runs on the Colab machine apart from the call, and the calls that follow are short (the Colab CLI fails on a call that lasts for minutes). */
function runStep(command) {
  remote(python("rm -f /content/step.exit /content/step.out"));
  remote(`import subprocess\nsubprocess.Popen(${JSON.stringify(`(${command}) > /content/step.out 2>&1; echo $? > /content/step.exit`)}, shell=True, start_new_session=True)\nprint("started")\n`);
  for (let waited = 0; waited < 7200; waited += 15) {
    spawnSync("sleep", ["15"]);
    if (/^\d+$/.test(fetched("/content/step.exit").trim())) break;
  }
  return fetched("/content/step.out");
}

console.log(`session ${session}`);
const known = clean(sh("colab", ["sessions"]).stdout);
if (!known.includes(`[${session}]`)) {
  const made = sh("colab", ["new", "-s", session, "--high-mem"]);
  if (made.status !== 0) {
    console.error(`${made.stdout}${made.stderr}`.trim());
    console.error("COLAB: FAILED, no machine was given, nothing was run");
    process.exit(1);
  }
  console.log("new session");
}

// what goes up: the files of the repository that matter (tracked and new, not ignored), as one archive
const files = sh("git", [
  "ls-files",
  "-co",
  "--exclude-standard",
  "packages",
  "sdk",
  "code",
  "examples",
  "formal",
  ".github",
  "README.md",
  ".npmrc",
  ".gitignore",
  "scripts",
  "package.json",
  "tsconfig.json",
  "vitest.config.ts",
  "biome.json",
]).stdout;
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

/** The tree as one commit on top of what is pushed, for a user that is not root (as in CI). Docker is not there: tiers.mjs says SKIP. */
function tierSteps(tier) {
  const bundle = join(work, "repo.bundle");
  if (sh("git", ["bundle", "create", bundle, "origin/main", "HEAD"]).status !== 0) throw new Error("could not make the bundle");
  for (let attempt = 0; attempt < 4; attempt++) {
    sh("colab", ["upload", "-s", session, bundle, "/content/repo.bundle"]);
    if (remote(python("git bundle verify /content/repo.bundle >/dev/null 2>&1; echo $?")).trim() !== "") break;
  }
  const base = sh("git", ["rev-parse", "origin/main"]).stdout.trim();
  const asUser = (command) => `su tester -c ${JSON.stringify(`cd ~/repo && ${command}`).replaceAll("$", "\\$")}`;
  return [
    [
      "machine",
      "(apt-get update -qq; apt-get install -y -qq bubblewrap ripgrep default-jre-headless) >/dev/null 2>&1; [ -x /usr/bin/node ] && node --version | grep -qE 'v2[2-9]' || (curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y -qq nodejs) >/dev/null 2>&1; id tester >/dev/null 2>&1 || useradd -m -s /bin/bash tester; nproc; node --version; java -version 2>&1 | head -1",
    ],
    [
      "copy",
      `rm -rf /home/tester/repo /tmp/.sakura-remote && git clone -q /content/repo.bundle -b main /home/tester/repo 2>/dev/null || git clone -q /content/repo.bundle /home/tester/repo; cd /home/tester/repo && git checkout -q ${base} && git ls-files -z packages sdk code scripts examples formal | xargs -0 rm -f && tar xzf /content/repo.tgz && cp /content/tools.tgz /home/tester/ && git config user.name t && git config user.email t@localhost && git add -A && git commit -q -m "the tree under test" ; git update-ref refs/remotes/origin/main ${base}; git diff --stat ${base} | tail -1; chown -R tester /home/tester`,
    ],
    ["install", asUser("npm ci --no-audit --no-fund 2>&1 | tail -1; npm ci --prefix code --no-audit --no-fund 2>&1 | tail -1")],
    [
      `tier ${tier}`,
      asUser(
        `node scripts/tiers.mjs ${tier} --base ${base} --keep-going > ~/tier.log 2>&1; grep -E '×|✖|FAIL|SURVIVED|NOT APPLIED|CRASHED|TIMEOUT|VIOLATION|not ok|AssertionError|of [0-9]+ caught' ~/tier.log | head -60; sed -n '/^tier: /,$p' ~/tier.log`,
      ),
    ],
  ];
}

const steps = values.tier
  ? tierSteps(values.tier)
  : [
      [
        "unpack and install",
        'rm -rf /content/repo /tmp/.sakura-remote && mkdir /content/repo && cd /content/repo && tar xzf ../repo.tgz 2>/dev/null; npm install --no-audit --no-fund 2>&1 | tail -1; (cd code && rm -f package-lock.json && sed -i \'s#"sakura-agent-tools": "[^"]*"#"sakura-agent-tools": "file:/content/tools.tgz"#\' package.json && npm install --no-audit --no-fund 2>&1 | tail -1)',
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
  // a tier says itself which step failed; the words of its log (a survivor's name, a test about errors) are not a verdict
  if (name.startsWith("tier ")) failed ||= /^FAIL /m.test(out) || !/^PASS /m.test(out);
  else if (/× |FAIL|Error:|missing\n.*later: cat/.test(out) && !/Tests +\d+ passed/.test(out) && name !== "unpack and install") failed = true;
  if (name.startsWith("the real CLI") && !(out.includes("later: finished-over-ssh") && out.includes("at exit: missing"))) failed = true;
}
if (!values.keep) sh("colab", ["stop", "-s", session]);
console.log(failed ? "\nCOLAB: FAILED" : "\nCOLAB: passed");
process.exit(failed ? 1 : 0);
