// Speed and memory of the real program, with the scripted model (SAKURACODE_FAUX_SCRIPT: no network, the same every time). Budgets are about ten times what a quiet machine
// measured, so that only a change that makes something an order of magnitude worse fails. `npm run test:perf` in code/, and the release tier.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const bin = new URL("../bin/sakuracode.mjs", import.meta.url).pathname;
const driver = new URL("../test/pty/latency.py", import.meta.url).pathname;
let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), "cli-perf-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

const environment = (script?: string): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: join(root, "home"),
  SAKURA_HOME: join(root, "home", ".sakura"),
  SAKURA_JOBS_DIR: join(root, "jobs"),
  BROWSER_USE_HEADLESS: "1",
  ...(script ? { SAKURACODE_FAUX_SCRIPT: script } : {}),
});

/** Runs the program to its end and says how long it took and the most memory it had (the resident size, looked at every 50 ms). */
function run(args: string[], script?: string): Promise<{ seconds: number; peakMb: number; code: number | null }> {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", bin, ...args], { cwd: root, env: environment(script), stdio: "ignore" });
    let peak = 0;
    const timer = setInterval(() => {
      const out = spawnSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" }).stdout.trim();
      if (out) peak = Math.max(peak, Number(out) / 1024);
    }, 50);
    child.on("exit", (code) => {
      clearInterval(timer);
      resolve({ seconds: (performance.now() - started) / 1000, peakMb: peak, code });
    });
  });
}

/** What was measured, shown when PERF_REPORT=1 (to set a budget from data). */
const report = (text: string): void => {
  if (process.env.PERF_REPORT) console.log(`PERF ${text}`);
};

describe("speed and memory of the program", () => {
  it("--version answers within a second or two", async () => {
    const { seconds } = await run(["--version"]);
    report(`--version ${seconds.toFixed(2)} s`);
    assert.ok(seconds < 3, `${seconds.toFixed(2)} s`);
  });

  it("a run with one reply (the whole program, start to end) takes a few seconds at most and under 300 MB", async () => {
    const script = join(root, "one.json");
    writeFileSync(script, JSON.stringify([{ text: "hello" }]));
    const { seconds, peakMb, code } = await run(["exec", "--yolo", "--no-browser", "hi"], script);
    assert.equal(code, 0);
    report(`one reply: ${seconds.toFixed(2)} s, peak ${peakMb.toFixed(0)} MB`);
    assert.ok(seconds < 8, `${seconds.toFixed(2)} s`);
    assert.ok(peakMb < 300, `${peakMb.toFixed(0)} MB`);
  });

  it("200 commands in one run: the time grows with the number of commands and the memory stays under 400 MB", async () => {
    const script = join(root, "many.json");
    writeFileSync(script, JSON.stringify([...Array.from({ length: 200 }, (_, n) => ({ toolCalls: [{ name: "bash", args: { command: `echo ${n}` } }] })), { text: "done" }]));
    const { seconds, peakMb, code } = await run(["exec", "--yolo", "--no-browser", "go"], script);
    assert.equal(code, 0);
    report(`200 commands: ${seconds.toFixed(1)} s, peak ${peakMb.toFixed(0)} MB`);
    assert.ok(seconds < 120, `${seconds.toFixed(1)} s for 200 commands`);
    assert.ok(peakMb < 400, `${peakMb.toFixed(0)} MB`);
  });

  it("200 commands left running in the background do not slow the next start of that conversation down", async () => {
    const script = join(root, "again.json");
    writeFileSync(script, JSON.stringify([{ text: "hello" }]));
    await run(["exec", "--yolo", "--no-browser", "hi"], script);
    const id = readdirSync(join(root, "home", ".sakura", "sessions"))
      .find((name) => name.endsWith(".jsonl"))!
      .slice(0, -".jsonl".length);
    const resumed = async () => {
      const times: number[] = [];
      for (let i = 0; i < 3; i++) {
        const { seconds, code } = await run(["exec", "--resume", id, "--yolo", "--no-browser", "hi"], script);
        assert.equal(code, 0);
        times.push(seconds);
      }
      return Math.min(...times);
    };
    const before = await resumed();
    const pids: number[] = [];
    try {
      for (let i = 0; i < 200; i++) {
        const pid = spawn("sleep", ["300"], { detached: true, stdio: "ignore" }).pid as number;
        pids.push(pid);
        const startTime = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.trim();
        const directory = join(root, "jobs", id, `left${i}`);
        mkdirSync(directory, { recursive: true });
        const record = { id: `left${i}`, pid, command: "sleep 300", cwd: "/", startedAt: new Date().toISOString(), startTime, kind: "background", output: "", owner: "" };
        writeFileSync(join(directory, "meta.json"), JSON.stringify(record));
      }
      const after = await resumed();
      report(`resume: ${before.toFixed(2)} s, with 200 commands left running ${after.toFixed(2)} s`);
      assert.ok(after < before * 2 + 0.2, `${after.toFixed(2)} s, ${before.toFixed(2)} s without them`);
    } finally {
      for (const pid of pids) process.kill(-pid, "SIGKILL");
    }
  });

  it("200 sub-agents at the same time: all of them report, and the memory stays under 400 MB", async () => {
    const script = join(root, "agents.json");
    const calls = Array.from({ length: 200 }, (_, n) => ({ name: "delegate", args: { message: `task ${n}`, background: true } }));
    writeFileSync(script, JSON.stringify([{ toolCalls: calls }, ...Array.from({ length: 600 }, () => ({ text: "done" }))]));
    const { seconds, peakMb, code } = await run(["exec", "--yolo", "--no-browser", "go"], script);
    assert.equal(code, 0);
    report(`200 sub-agents: ${seconds.toFixed(1)} s, peak ${peakMb.toFixed(0)} MB`);
    assert.ok(seconds < 30, `${seconds.toFixed(1)} s`);
    assert.ok(peakMb < 400, `${peakMb.toFixed(0)} MB`);
  });

  it("the output of a command is not kept: a command that prints 1000 MB does not make the program much bigger than one that prints 200 MB", async () => {
    const printing = async (mb: number) => {
      const script = join(root, `big${mb}.json`);
      writeFileSync(script, JSON.stringify([{ toolCalls: [{ name: "bash", args: { command: `head -c ${mb * 1_048_576} /dev/zero | tr '\\0' 'x'; echo` } }] }, { text: "done" }]));
      return run(["exec", "--yolo", "--no-browser", "go"], script);
    };
    // not less than 200: below that Node has not yet begun to give memory back (Linux: 50 MB 180, 250 MB 354, 500 MB 440, 1000 MB 439)
    const small = await printing(200);
    const large = await printing(1000);
    assert.equal(small.code, 0);
    assert.equal(large.code, 0);
    report(`200 MB output: ${small.seconds.toFixed(1)} s, peak ${small.peakMb.toFixed(0)} MB; 1000 MB: ${large.seconds.toFixed(1)} s, peak ${large.peakMb.toFixed(0)} MB`);
    assert.ok(small.seconds < 60, `${small.seconds.toFixed(1)} s`);
    assert.ok(small.peakMb < 600, `${small.peakMb.toFixed(0)} MB`);
    assert.ok(large.peakMb < small.peakMb * 1.6 + 100, `${large.peakMb.toFixed(0)} MB for 1000 MB of output, ${small.peakMb.toFixed(0)} MB for 200`);
  });

  it("the terminal screen: the first screen comes in a couple of seconds, a key shows at once when the program is idle and while a long answer is drawn", () => {
    const script = join(root, "long.json");
    const answer = Array.from({ length: 400 }, (_, n) => `line ${n} of a long answer with some words in it`).join("\n");
    writeFileSync(script, JSON.stringify([{ text: answer }]));
    const out = spawnSync("python3", ["-I", driver, "40", "120", root, "--", process.execPath, "--disable-warning=ExperimentalWarning", bin, "--no-browser"], { env: environment(script), encoding: "utf8", timeout: 120_000 });
    const measured = JSON.parse(out.stdout.trim().split("\n").at(-1) ?? "{}") as { first_screen_ms: number; idle_echo_ms: { p90: number }; drawing_echo_ms: { p90: number; samples: number }; rss_after_mb: number };
    report(`screen: ${JSON.stringify(measured)}`);
    assert.ok(measured.first_screen_ms < 3000, JSON.stringify(measured));
    assert.ok(measured.idle_echo_ms.p90 < 250, JSON.stringify(measured));
    assert.ok(measured.drawing_echo_ms.samples > 5 && measured.drawing_echo_ms.p90 < 400, JSON.stringify(measured));
    assert.ok(measured.rss_after_mb < 400, JSON.stringify(measured));
  });
});
