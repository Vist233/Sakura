// Exact details of the bash tool: the default time a background command gets to fail, what is shown of its first output, what is not told when the pid is not known, and the passing of output while a command runs.
import { describe, expect, it } from "vitest";
import { createBashTool } from "../src/builtin/bash.ts";
import { run, useSandbox } from "./helpers.ts";

const box = useSandbox();

describe("a command started in the background, with the default time to fail (one second)", () => {
  it("one that fails within the second is a failure with its code and its words, not a task that was started", async () => {
    const result = await run(createBashTool(), box.env, { command: "echo oops; sleep 0.3; exit 3", background: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("oops");
    expect(result.text).toContain("exited with code 3");
    expect(result.text).not.toContain("started in the background");
  });

  it("one that is still going after the second is a task that was started", async () => {
    const result = await run(createBashTool(), box.env, { command: "echo first; sleep 5", background: true });
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("started in the background");
    const pid = Number(/pid: (\d+)/.exec(result.text)?.[1]);
    process.kill(-pid, "SIGKILL");
  });
});

describe("what is shown of the output of a task that was just started", () => {
  it("the last 20 lines, not 21", async () => {
    const result = await run(createBashTool({ backgroundGraceMs: 400 }), box.env, { command: "for i in $(seq 1 30); do echo line-$i; done; sleep 5", background: true });
    const lines = [...result.text.matchAll(/line-(\d+)/g)].map((match) => Number(match[1]));
    expect(lines[0]).toBe(11);
    expect(lines.at(-1)).toBe(30);
    expect(lines.length).toBe(20);
    process.kill(-Number(/pid: (\d+)/.exec(result.text)?.[1]), "SIGKILL");
  });

  it("at most 4,000 bytes of it", async () => {
    const result = await run(createBashTool({ backgroundGraceMs: 400 }), box.env, { command: "head -c 9000 /dev/zero | tr '\\0' 'y'; echo; sleep 5", background: true });
    const shown = result.text.split("Output so far (last lines):\n")[1] ?? "";
    expect(shown.length).toBeGreaterThan(3000);
    expect(shown.length).toBeLessThanOrEqual(4000);
    process.kill(-Number(/pid: (\d+)/.exec(result.text)?.[1]), "SIGKILL");
  });
});

describe("a task whose pid is not known (a start that is not finished on another machine, or the number 1)", () => {
  const spawnedWith = (pid: number) =>
    ({
      ...box.env,
      spawn: () => ({ pid, outputFile: "/tmp/nowhere/out", wait: () => new Promise<never>(() => undefined), kill() {}, finished: false }),
      stat: async () => undefined,
      readFile: async () => new Uint8Array(),
    }) as unknown as typeof box.env;
  for (const pid of [0, 1]) {
    it(`pid ${pid} is not told, and no kill is suggested (it would stop the agent's own group or everything)`, async () => {
      const result = await run(createBashTool({ backgroundGraceMs: 100 }), spawnedWith(pid), { command: "sleep 30", background: true });
      expect(result.text).not.toMatch(/pid: \d|kill -- -/);
      expect(result.text).toContain("/tasks");
    });
  }
  it("pid 2 is told, and the kill is suggested", async () => {
    const result = await run(createBashTool({ backgroundGraceMs: 100 }), spawnedWith(2), { command: "sleep 30", background: true });
    expect(result.text).toContain("pid: 2");
    expect(result.text).toContain("kill -- -2");
  });
});

describe("the output of a command that is running", () => {
  it("is passed on with the id of the call while it runs, when the tool was given a place for it", async () => {
    const seen: Array<[string, string]> = [];
    const tool = createBashTool({ onOutput: (callId, output) => void seen.push([callId, output]) });
    await run(tool, box.env, { command: "echo streaming; sleep 1.5" });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(([callId]) => callId === "test")).toBe(true);
    expect(seen.some(([, output]) => output.includes("streaming"))).toBe(true);
  });
});

describe("a command that cannot be run at all", () => {
  it("is an error result with the reason, not a result that looks like success", async () => {
    const broken = {
      ...box.env,
      exec: async () => {
        throw new Error("the machine is gone");
      },
    } as unknown as typeof box.env;
    const result = await run(createBashTool(), broken, { command: "echo hi" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("the machine is gone");
  });
});
