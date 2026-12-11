import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createBashTool, softLimitFor } from "../src/builtin/bash.ts";
import { range, run, useSandbox } from "./helpers.ts";

const box = useSandbox();
const quick = (ms = 300) => createBashTool({ softTimeoutMs: ms, backgroundGraceMs: ms });
const field = (text: string, name: string) => text.match(new RegExp(`${name}: (.+)`))?.[1]?.trim() ?? "";
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("softLimitFor", () => {
  const cases: Array<[string, number]> = [
    ["echo hi", 120_000],
    ["sleep 10", 130_000],
    ["sleep 0.5; echo x", 120_500],
    ["  sleep 60 && make", 180_000],
    ["echo sleep 100", 120_000],
    ["sleeper 5", 120_000],
    ["sleep", 120_000],
    ["sleep abc", 120_000],
  ];
  for (const [command, expected] of cases) {
    it(`${JSON.stringify(command)} gets ${expected} ms`, () => {
      expect(softLimitFor(command, 120_000)).toBe(expected);
    });
  }
});

describe("a command started in the background", () => {
  for (const variant of range(8)) {
    it(`tells the agent the pid, the output file and how to stop it (variant ${variant})`, async () => {
      const result = await run(quick(250 + variant * 10), box.env, { command: "echo started; sleep 30", background: true });
      expect(result.isError).toBeUndefined();
      expect(result.text).toContain("started in the background");
      const pid = Number(field(result.text, "pid"));
      const file = field(result.text, "Output is being written to");
      expect(pid).toBeGreaterThan(0);
      expect(result.text).toContain(`kill -- -${pid}`);
      expect(result.text).toContain("started");
      expect(alive(pid)).toBe(true);
      await run(quick(), box.env, { command: `kill -- -${pid}` });
      await new Promise((done) => setTimeout(done, 300));
      expect(alive(pid)).toBe(false);
      expect(await readFile(file, "utf8")).toContain("started");
    });
  }

  it("the output file keeps filling after the command was started", async () => {
    const result = await run(quick(200), box.env, { command: "echo one; sleep 0.6; echo two", background: true });
    const file = field(result.text, "Output is being written to");
    expect(await readFile(file, "utf8")).not.toContain("two");
    await new Promise((done) => setTimeout(done, 900));
    expect(await readFile(file, "utf8")).toContain("two");
  });

  it("a command that finishes before the soft limit stays in the foreground", async () => {
    const result = await run(quick(2000), box.env, { command: "echo fast" });
    expect(result.text).toBe("fast");
  });

  it("a command in the foreground that runs past the limit is moved to the background, with its output so far, and the next command goes on", async () => {
    const tool = quick(400);
    await run(tool, box.env, { command: "cd /tmp && export KEPT=1" });
    const result = await run(tool, box.env, { command: "echo started; sleep 30" });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("started");
    expect(result.text).toContain("was moved to the background");
    const pid = Number(field(result.text, "pid"));
    expect(alive(pid)).toBe(true);
    expect((await run(tool, box.env, { command: "echo $KEPT; pwd -P" })).text).toMatch(/^1\n.*\/tmp$/);
    process.kill(-pid, "SIGKILL");
  });

  it("tells the agent when a command that was moved to the background ends", async () => {
    const endings: string[] = [];
    await quick(200).execute(
      { command: "echo a; sleep 0.8; echo b" },
      { env: box.env, signal: new AbortController().signal, callId: "m", log: undefined as never, notify: () => undefined, watch: () => (text) => endings.push(text) },
    );
    for (let tries = 0; tries < 60 && endings.length === 0; tries++) await new Promise((done) => setTimeout(done, 50));
    expect(endings[0]).toMatch(/^The background command \(pid \d+\) finished with exit code 0\. Its output is in \S+\.$/);
  });

  it("a command that starts with sleep N gets N extra seconds", async () => {
    const result = await run(quick(300), box.env, { command: "sleep 0.6; echo waited" });
    expect(result.text).toBe("waited");
  });

  it("a hard timeout still applies to a command in the background", async () => {
    const result = await run(quick(200), box.env, { command: "true; sleep 30", timeout: 0.6, background: true });
    const pid = Number(field(result.text, "pid"));
    expect(alive(pid)).toBe(true);
    await new Promise((done) => setTimeout(done, 1500));
    expect(alive(pid)).toBe(false);
  });

  it("does not tell a pid it does not know yet: a slow start on another machine must not give 'kill -- -0' (the group of the agent itself)", async () => {
    const slow = {
      ...box.env,
      spawn: () => ({ pid: 0, outputFile: "/tmp/nowhere/out", wait: () => new Promise<never>(() => undefined), kill() {}, finished: false }),
      stat: async () => undefined,
      readFile: async () => new Uint8Array(),
    } as unknown as typeof box.env;
    const result = await run(quick(100), slow, { command: "sleep 30", background: true });
    expect(result.text).not.toMatch(/pid: 0|kill -- -0/);
    expect(result.text).toContain("/tmp/nowhere/out");
  });

  it("dispose leaves a command in the background running (it is stopped by name, with its pid)", async () => {
    const result = await run(quick(200), box.env, { command: "true; sleep 30", background: true });
    const pid = Number(field(result.text, "pid"));
    expect(alive(pid)).toBe(true);
    await box.env.dispose();
    expect(alive(pid)).toBe(true);
    process.kill(-pid, "SIGKILL");
  });

  it("the abort signal stops a command before it is moved", async () => {
    const controller = new AbortController();
    const pending = run(quick(5000), box.env, { command: "sleep 30" }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    expect(result.isError).toBe(true);
  });

  it("points to the full output file when the output is cut", async () => {
    const result = await run(quick(5000), box.env, { command: "seq 1 5000" });
    const file = result.text.match(/Full output: (\S+?)\]/)?.[1];
    expect(file).toBeDefined();
    expect((await readFile(file!, "utf8")).trim().split("\n")).toHaveLength(5000);
  });

  for (const variant of range(8, 100)) {
    it(`output of a quick command is also saved to a file (variant ${variant})`, async () => {
      const handle = box.env.spawn(`echo saved${variant}`, {});
      const result = await handle.wait();
      expect(result.output.trim()).toBe(`saved${variant}`);
      expect(await readFile(handle.outputFile, "utf8")).toContain(`saved${variant}`);
      expect(handle.finished).toBe(true);
    });
  }
});

describe("telling the agent when a background command ends", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const [command, code] of [
    ["echo a; sleep 0.5; exit 0", 0],
    ["echo a; sleep 0.5; exit 3", 3],
    ["echo a; sleep 0.5; exit 127", 127],
  ] as Array<[string, number]>) {
    it(`notifies once, with the exit code ${code}, the pid and the output file`, async () => {
      const notices: string[] = [];
      const result = await run(quick(150), box.env, { command, background: true }, new AbortController().signal, (text) => notices.push(text));
      expect(notices).toEqual([]); // not while it is still running
      await wait(1200);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain(`pid ${field(result.text, "pid")}`);
      expect(notices[0]).toContain(`finished with exit code ${code}`);
      expect(notices[0]).toContain(field(result.text, "Output is being written to"));
    });
  }
  it("does not notify for a command that finished in the foreground", async () => {
    const notices: string[] = [];
    await run(quick(2000), box.env, { command: "echo quick" }, new AbortController().signal, (text) => notices.push(text));
    await wait(300);
    expect(notices).toEqual([]);
  });
  it("says when the command was stopped", async () => {
    const notices: string[] = [];
    const result = await run(quick(150), box.env, { command: "true; sleep 30", background: true }, new AbortController().signal, (text) => notices.push(text));
    await run(quick(), box.env, { command: `kill -- -${field(result.text, "pid")}` });
    await wait(1000);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/was stopped|finished with exit code/);
  });
  it("says when a hard timeout stopped it", async () => {
    const notices: string[] = [];
    await run(quick(150), box.env, { command: "true; sleep 30", timeout: 0.5, background: true }, new AbortController().signal, (text) => notices.push(text));
    await wait(2500);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("stopped by its timeout");
  });
});

describe("a background command is registered as pending work", () => {
  it("watch is called with the pid, and the end text is passed to it", async () => {
    const labels: string[] = [];
    const endings: string[] = [];
    const tool = quick(150);
    const result = await tool.execute(
      { command: "echo a; sleep 0.6; echo fin", background: true },
      {
        env: box.env,
        signal: new AbortController().signal,
        callId: "w",
        log: undefined as never,
        notify: () => undefined,
        watch: (label) => {
          labels.push(label);
          return (text) => endings.push(text);
        },
      },
    );
    expect(JSON.stringify(result.content)).toContain("started in the background");
    expect(labels).toHaveLength(1);
    expect(labels[0]).toMatch(/^background command \(pid \d+\)$/);
    for (let tries = 0; tries < 40 && endings.length === 0; tries++) await new Promise((done) => setTimeout(done, 50));
    expect(endings).toHaveLength(1);
    expect(endings[0]).toContain("finished with exit code 0");
  });

  it("a command that ends in time registers nothing", async () => {
    const labels: string[] = [];
    await createBashTool({ softTimeoutMs: 5000 }).execute(
      { command: "echo quick" },
      {
        env: box.env,
        signal: new AbortController().signal,
        callId: "w",
        log: undefined as never,
        notify: () => undefined,
        watch: (label) => {
          labels.push(label);
          return () => undefined;
        },
      },
    );
    expect(labels).toEqual([]);
  });
});

describe("bash: wake", () => {
  /** Runs a command that moves to the background and returns the options its watch call got. */
  async function optionsFor(args: Record<string, unknown>, tool = quick(100)) {
    const seen: Array<{ label: string; options: unknown }> = [];
    const result = await tool.execute(
      { command: "echo a; sleep 0.5", background: true, ...args },
      {
        env: box.env,
        signal: new AbortController().signal,
        callId: "w",
        log: undefined as never,
        notify: () => undefined,
        watch: (label, options) => {
          seen.push({ label, options });
          return () => undefined;
        },
      },
    );
    return { seen, result };
  }

  it("is described to the model", () => {
    const description = createBashTool().description;
    expect(description).toContain("`wake: true`");
    expect(description).toContain("`wake: false`");
    expect(description).toContain("application's own setting");
  });

  it("wake: true is passed on for a command in the background", async () => {
    const { seen } = await optionsFor({ wake: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options).toEqual({ wake: true });
  });

  it("wake: false is passed on as false and not as nothing", async () => {
    const { seen } = await optionsFor({ wake: false });
    expect(seen[0]!.options).toEqual({ wake: false });
  });

  it("without wake nothing is passed", async () => {
    const { seen } = await optionsFor({});
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options).toBeUndefined();
  });

  it("wake goes with background: true too", async () => {
    const { seen } = await optionsFor({ background: true, wake: true }, createBashTool({ backgroundGraceMs: 100 }));
    expect(seen[0]!.options).toEqual({ wake: true });
  });

  it("a value that is not a boolean is an error result naming it, and nothing starts", async () => {
    const { seen, result } = await optionsFor({ wake: "yes" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("wake");
    expect(seen).toEqual([]);
  });

  it("wake means nothing to a command that ends in time: nothing is registered", async () => {
    const { seen, result } = await optionsFor({ command: "echo quick", wake: true, background: false }, createBashTool({ softTimeoutMs: 5000 }));
    expect(seen).toEqual([]);
    expect(JSON.stringify(result.content)).toContain("quick");
  });

  it("cancelling the run after a command is running in the background does not stop it: a task outlives the turn that started it", async () => {
    const controller = new AbortController();
    const result = await quick(100).execute(
      { command: "echo a; sleep 20", background: true },
      { env: box.env, signal: controller.signal, callId: "w", log: undefined as never, notify: () => undefined, watch: () => () => undefined },
    );
    const pid = Number(field(result.content.map((part) => ("text" in part ? part.text : "")).join(""), "pid"));
    controller.abort();
    await new Promise((done) => setTimeout(done, 600));
    expect(alive(pid)).toBe(true);
    process.kill(-pid, "SIGKILL");
  });

  it("cancelling the run while the command is being started stops it, and says that it was killed", async () => {
    const controller = new AbortController();
    const pending = run(createBashTool({ backgroundGraceMs: 1500 }), box.env, { command: "echo a; sleep 20", background: true }, controller.signal);
    setTimeout(() => controller.abort(), 300);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Command exited with code unknown (killed).");
  });

  it("a command that ends by itself reports its end without taking back the wish", async () => {
    const endings: Array<{ text: string; ending: unknown }> = [];
    await quick(100).execute(
      { command: "echo a; sleep 0.4", wake: true, background: true },
      {
        env: box.env,
        signal: new AbortController().signal,
        callId: "w",
        log: undefined as never,
        notify: () => undefined,
        watch: () => (text, ending) => endings.push({ text, ending }),
      },
    );
    for (let tries = 0; tries < 60 && endings.length === 0; tries++) await new Promise((done) => setTimeout(done, 50));
    expect(endings).toHaveLength(1);
    expect(endings[0]!.ending).toBeUndefined();
  });
});

describe("the time left for the run", () => {
  it("the default limit of a foreground command is 600 seconds", () => {
    expect(createBashTool().description).toContain("after 600 seconds");
  });

  it("caps a command at what is left, and says that this is why it was interrupted", async () => {
    const tool = createBashTool({ softTimeoutMs: 60_000, remainingMs: () => 1000 });
    const started = Date.now();
    const result = await run(tool, box.env, { command: "echo start; sleep 30" });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("start");
    expect(result.text).toContain("(all the time left for this run)");
  });

  it("also caps a `timeout` the model asked for", async () => {
    const tool = createBashTool({ remainingMs: () => 1000 });
    const result = await run(tool, box.env, { command: "sleep 30", timeout: 0.5 });
    expect(result.text).toContain("Command timed out after 0.5 seconds."); // shorter than what is left: not capped
    const long = await run(tool, box.env, { command: "sleep 30", timeout: 5 });
    expect(long.text).toContain("because that is all the time left for this run");
  });

  it("leaves a command alone when there is time, or no limit", async () => {
    expect((await run(createBashTool({ remainingMs: () => 60_000 }), box.env, { command: "echo fine" })).text).toBe("fine");
    expect((await run(createBashTool({ remainingMs: () => undefined }), box.env, { command: "echo fine" })).text).toBe("fine");
  });
});
