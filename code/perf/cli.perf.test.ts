// Speed and memory of the real program, with the scripted model (SAKURACODE_FAUX_SCRIPT: no network, the same every time). Budgets are about ten times what a quiet machine
// measured, so that only a change that makes something an order of magnitude worse fails. `npm run test:perf` in code/, and the release tier.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("speed and memory of the program", () => {
  it("--version answers within a second or two", async () => {
    const { seconds } = await run(["--version"]);
    assert.ok(seconds < 3, `${seconds.toFixed(2)} s`);
  });

  it("a run with one reply (the whole program, start to end) takes a few seconds at most and under 300 MB", async () => {
    const script = join(root, "one.json");
    writeFileSync(script, JSON.stringify([{ text: "hello" }]));
    const { seconds, peakMb, code } = await run(["exec", "--yolo", "--no-browser", "hi"], script);
    assert.equal(code, 0);
    assert.ok(seconds < 8, `${seconds.toFixed(2)} s`);
    assert.ok(peakMb < 300, `${peakMb.toFixed(0)} MB`);
  });

  it("200 commands in one run: the time grows with the number of commands and the memory stays under 400 MB", async () => {
    const script = join(root, "many.json");
    writeFileSync(script, JSON.stringify([...Array.from({ length: 200 }, (_, n) => ({ toolCalls: [{ name: "bash", args: { command: `echo ${n}` } }] })), { text: "done" }]));
    const { seconds, peakMb, code } = await run(["exec", "--yolo", "--no-browser", "go"], script);
    assert.equal(code, 0);
    assert.ok(seconds < 120, `${seconds.toFixed(1)} s for 200 commands`);
    assert.ok(peakMb < 400, `${peakMb.toFixed(0)} MB`);
  });

  it("a command that prints 50 MB does not make the program as big as the output", async () => {
    const script = join(root, "big.json");
    writeFileSync(script, JSON.stringify([{ toolCalls: [{ name: "bash", args: { command: "head -c 52428800 /dev/zero | tr '\\0' 'x'; echo" } }] }, { text: "done" }]));
    const { seconds, peakMb, code } = await run(["exec", "--yolo", "--no-browser", "go"], script);
    assert.equal(code, 0);
    assert.ok(seconds < 60, `${seconds.toFixed(1)} s`);
    assert.ok(peakMb < 600, `${peakMb.toFixed(0)} MB`);
  });

  it("the terminal screen: the first screen comes in a couple of seconds, a key shows at once when the program is idle and while a long answer is drawn", () => {
    const script = join(root, "long.json");
    const answer = Array.from({ length: 400 }, (_, n) => `line ${n} of a long answer with some words in it`).join("\n");
    writeFileSync(script, JSON.stringify([{ text: answer }]));
    const out = spawnSync("python3", ["-I", driver, "40", "120", root, "--", process.execPath, "--disable-warning=ExperimentalWarning", bin, "--no-browser"], { env: environment(script), encoding: "utf8", timeout: 120_000 });
    const measured = JSON.parse(out.stdout.trim().split("\n").at(-1) ?? "{}") as { first_screen_ms: number; idle_echo_ms: { p90: number }; drawing_echo_ms: { p90: number; samples: number }; rss_after_mb: number };
    assert.ok(measured.first_screen_ms < 3000, JSON.stringify(measured));
    assert.ok(measured.idle_echo_ms.p90 < 250, JSON.stringify(measured));
    assert.ok(measured.drawing_echo_ms.samples > 5 && measured.drawing_echo_ms.p90 < 400, JSON.stringify(measured));
    assert.ok(measured.rss_after_mb < 400, JSON.stringify(measured));
  });
});
