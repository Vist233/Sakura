// A sub-agent belongs to the agent that started it: closing stops it, what it spends counts, the time that is left is its time too, and it starts with
// nothing from another one. And plugin objects are shared between the two: what one kernel does must not reach the other. Real assembly, scripted model.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderError } from "@sakura/kernel";
import type { LlmClient, LlmRequest, Plugin } from "@sakura/kernel";
import { limitsPlugin } from "@sakura/plugin-limits";
import { reviewPlugin } from "@sakura/plugin-review";
import { createFauxClient } from "@sakura/testing";
import type { FauxTurn } from "@sakura/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgent } from "../src/index.ts";
import type { Agent } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sub-agent-life-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isChild = (request: LlmRequest) => request.system.includes("You are a sub-agent");
const said = (request: LlmRequest) => request.messages.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
const delegate = (args: Record<string, unknown>): FauxTurn => ({ toolCalls: [{ name: "delegate", args }] });
/** A sub-agent nothing stops ends here, so that a broken rule fails a test and does not hang it. */
const MOST = 200;
const work: FauxTurn = { toolCalls: [{ name: "nope", args: {} }] };

/** The parent and its sub-agents talk to one scripted model; `childMs` is how long a reply to a sub-agent takes. */
function model(parent: (n: number, request: LlmRequest) => FauxTurn, child: (n: number, request: LlmRequest) => FauxTurn, childMs = 0) {
  const count = { parent: 0, child: 0, tokens: 0 };
  const base = createFauxClient((request) => (isChild(request) ? (++count.child > MOST ? { text: "enough" } : child(count.child, request)) : parent(++count.parent, request)));
  const client: LlmClient = {
    ...base,
    async *stream(request, signal) {
      if (childMs && isChild(request)) await sleep(childMs);
      for await (const event of base.stream(request, signal)) {
        if (event.type === "usage") count.tokens += event.usage.input + event.usage.output + event.usage.cacheRead + event.usage.cacheWrite;
        yield event;
      }
    },
  };
  return { client, count };
}
async function go(agent: Agent, input: string) {
  const handle = agent.run(input);
  const events = [];
  for await (const event of handle.events) events.push(event);
  return { events, result: await handle.result };
}
const total = async (agent: Agent) => {
  const usage = await agent.usage();
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
};

describe("closing the agent", () => {
  for (const sessionFile of [undefined, "main.jsonl"]) {
    it(`stops its background sub-agents: afterwards no request is made and no file grows (${sessionFile ?? "in memory"})`, async () => {
      const { client, count } = model(
        (n) => (n === 1 ? delegate({ message: "go", background: true }) : { text: "end" }),
        () => work,
        10,
      );
      const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {}, ...(sessionFile ? { sessionFile: join(dir, sessionFile) } : {}) });
      await go(agent, "x");
      await sleep(60);
      await agent.close();
      const before = count.child;
      const size = async () => (sessionFile ? (await stat(join(dir, "main/agents/general-1.jsonl"))).size : 0);
      const bytes = await size();
      expect(before).toBeGreaterThan(0);
      await sleep(150);
      expect(count.child).toBe(before);
      expect(await size()).toBe(bytes);
    });
  }

  it("stops a run that is going, and the sub-agent it waits for", async () => {
    const { client, count } = model(
      () => delegate({ message: "go" }),
      () => work,
      10,
    );
    const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {}, sessionFile: join(dir, "main.jsonl") });
    const running = go(agent, "x");
    await sleep(80);
    await agent.close();
    expect((await running).result.reason).toBe("cancelled");
    const before = count.child;
    await sleep(100);
    expect(count.child).toBe(before);
  });
});

describe("the limits of the agent hold for its sub-agents", () => {
  for (const background of [false, true]) {
    it(`what sub-agents spend is in usage(), all of it (${background ? "background" : "foreground"})`, async () => {
      const { client, count } = model(
        (n) => (n <= 2 ? delegate({ message: `go ${n}`, background }) : { text: "end" }),
        (n) => (n % 5 === 0 ? { text: "done" } : work),
      );
      const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {} });
      await go(agent, "x");
      while (agent.pending().watching.length > 0) await sleep(5);
      expect(count.child).toBeGreaterThanOrEqual(5);
      expect(await total(agent)).toBe(count.tokens);
      await agent.close();
    });
  }

  it("what was spent before a sub-agent was stopped counts too", async () => {
    const { client, count } = model(
      (n) => (n === 1 ? delegate({ message: "go", background: true }) : { text: "end" }),
      () => ({ toolCalls: [{ name: "bash", args: { command: "sleep 30" } }] }),
    );
    const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {} });
    await go(agent, "x");
    while (count.child === 0) await sleep(5);
    await sleep(50);
    await agent.close(); // the sub-agent is in the middle of a turn
    expect(await total(agent)).toBe(count.tokens);
  });

  it("a token limit pauses a sub-agent at the turn that reaches it, and then the agent", async () => {
    const usage = { input: 500, output: 500 };
    const { client, count } = model(
      (n) => (n === 1 ? { ...delegate({ message: "go" }), usage } : { text: "end", usage }),
      () => ({ ...work, usage }),
    );
    const agent = await createAgent({ model: client, cwd: dir, plugins: [limitsPlugin({ maxTokens: 5000 })], subAgents: {} });
    const { result } = await go(agent, "x");
    expect(result).toEqual({ reason: "paused", pause: "budget" });
    expect(count.child).toBe(4);
    await agent.close();
  });

  it("a time limit stops the sub-agent the agent waits for, and what it did is kept", async () => {
    const { client } = model(
      (n) => (n === 1 ? delegate({ message: "go" }) : { text: "end" }),
      (n) => ({ ...work, text: `step ${n}` }),
      50,
    );
    const agent = await createAgent({ model: client, cwd: dir, plugins: [limitsPlugin({ maxRunSeconds: 0.4 })], subAgents: {} });
    const started = Date.now();
    const { result, events } = await go(agent, "x");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toEqual({ reason: "paused", pause: "budget" });
    expect(JSON.stringify(events.filter((event) => event.type === "tool_end"))).toMatch(/step \d.*time limit/);
    await agent.close();
  });
});

describe("a new sub-agent starts with nothing", () => {
  it("also after the session was reopened, when an earlier one left its conversation there", async () => {
    const seen: string[][] = [];
    for (const task of ["FIRST", "SECOND"]) {
      const { client } = model(
        (n) => (n === 1 ? delegate({ message: task }) : { text: "end" }),
        (_n, request) => {
          seen.push(said(request));
          return { text: "done" };
        },
      );
      const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {}, sessionFile: join(dir, "main.jsonl") });
      await go(agent, "x");
      await agent.close();
    }
    expect(seen).toEqual([["FIRST"], ["SECOND"]]);
  });
});

describe("a sub-agent from before the session was reopened", () => {
  it("goes on with what it knew when it is given a message, and only what is new is charged", async () => {
    const seen: string[][] = [];
    let spent = 0;
    for (const args of [{ message: "FIRST" }, { message: "MORE", to: "general-1" }]) {
      const { client, count } = model(
        (n) => (n === 1 ? delegate(args) : { text: "end" }),
        (_n, request) => {
          seen.push(said(request));
          return { text: "done" };
        },
      );
      const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {}, sessionFile: join(dir, "main.jsonl") });
      await go(agent, "x");
      spent += count.tokens;
      expect(await total(agent)).toBe(spent);
      await agent.close();
    }
    expect(seen).toEqual([["FIRST"], ["FIRST", "done", "MORE"]]);
  });

  it("is opened once by two messages at once, and an id that is no sub-agent's opens nothing", async () => {
    let answers: string[] = [];
    for (const calls of [
      [{ message: "FIRST" }],
      [
        { message: "A", to: "general-1", background: true },
        { message: "B", to: "general-1", background: true },
        { message: "C", to: "../main" },
      ],
    ]) {
      const { client } = model(
        (n, request) => {
          if (n > 1) answers = said(request).slice(-calls.length);
          return n === 1 ? { toolCalls: calls.map((args) => ({ name: "delegate", args })) } : { text: "end" };
        },
        () => ({ text: "done" }),
        20,
      );
      const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {}, sessionFile: join(dir, "main.jsonl") });
      await go(agent, "x");
      await agent.close();
    }
    expect(answers[0]).toMatch(/Started sub-agent general-1/);
    expect(answers[1]).toMatch(/reads your message before its next step/);
    expect(answers[2]).toMatch(/There is no sub-agent/);
  });
});

describe("where a sub-agent's conversation is", () => {
  it("is told to the agent when it is kept in a file its tools can read", async () => {
    const results: string[] = [];
    const { client } = model(
      (n, request) => {
        if (n > 1) results.push(said(request).at(-1)!);
        return n === 1 ? delegate({ message: "FIND ME" }) : { text: "end" };
      },
      () => ({ text: "done" }),
    );
    const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {}, sessionFile: join(dir, "main.jsonl") });
    await go(agent, "x");
    await agent.close();
    const path = /(\S+general-1\.jsonl)/.exec(results[0]!)?.[1];
    expect(await readFile(path!, "utf8")).toContain("FIND ME");
  });

  it("is not told when the file tools cannot reach it", async () => {
    const results: string[] = [];
    const { client } = model(
      (n, request) => {
        if (n > 1) results.push(said(request).at(-1)!);
        return n === 1 ? delegate({ message: "go" }) : { text: "end" };
      },
      () => ({ text: "done" }),
    );
    const agent = await createAgent({ model: client, cwd: await mkdtemp(join(dir, "work-")), confine: true, plugins: [], subAgents: {}, sessionFile: join(dir, "main.jsonl") });
    await go(agent, "x");
    await agent.close();
    expect(results[0]).not.toContain(".jsonl");
  });
});

describe("a plugin object shared by an agent and its sub-agents", () => {
  it("review: each decision is shown to the host of the agent that made the call", async () => {
    const review: Plugin = reviewPlugin({ manual: { name: "yes", review: async () => ({ kind: "allow" }) } });
    const { client } = model(
      (n) => (n === 1 ? delegate({ message: "go", background: true }) : n < 6 ? { toolCalls: [{ name: "bash", args: { command: `echo ${n}` } }] } : { text: "end" }),
      (n) => (n < 4 ? { toolCalls: [{ name: "bash", args: { command: `echo child ${n}` } }] } : { text: "done" }),
    );
    const agent = await createAgent({ model: client, cwd: dir, plugins: [review], subAgents: {} });
    const { events } = await go(agent, "x");
    const shown = events.flatMap((event) => (event.type === "plugin" && event.name === "review" ? [(event.data as { callId: string }).callId] : []));
    const recorded = (await agent.log.branch()).flatMap((entry) => (entry.type === "custom" && entry.customType === "review" ? [(entry.data as { callId: string }).callId] : []));
    expect(recorded).toHaveLength(5);
    expect(shown).toEqual(recorded);
    await agent.close();
  });
});

describe("each sub-agent has a shell of its own", () => {
  const bash = (command: string): FauxTurn => ({ toolCalls: [{ name: "bash", args: { command } }] });

  it("a sub-agent's commands do not wait for the agent's, nor for another sub-agent's", async () => {
    // every one waits for a file that only the next one writes: with one shell for all this never ends
    const wait = (file: string) => `for i in $(seq 1 100); do [ -e ${file} ] && echo met && exit 0; sleep 0.05; done; echo alone`;
    const { client } = model(
      (n) => (n === 1 ? delegate({ message: "first", background: true }) : n === 2 ? delegate({ message: "second", background: true }) : n === 3 ? bash(wait("one")) : { text: "end" }),
      (_n, request) => (said(request).length > 1 ? { text: "done" } : said(request)[0] === "first" ? bash(`(${wait("two")}) && touch one`) : bash("touch two")),
    );
    const agent = await createAgent({ model: client, cwd: dir, subAgents: {}, sessionFile: join(dir, "main.jsonl") });
    await go(agent, "x");
    await agent.close();
    const log = await readFile(join(dir, "main.jsonl"), "utf8");
    expect(log).toContain('"text":"met"');
    expect(log).not.toContain('"text":"alone');
  });

  it("its cd and export do not reach the agent, nor the agent's it", async () => {
    const { client } = model(
      (n) =>
        n === 1 ? bash("mkdir -p mine && cd mine && export WHO=agent") : n === 2 ? delegate({ message: "go" }) : n === 3 ? bash('echo "agent sees $WHO in $(basename "$PWD")"') : { text: "end" },
      (n) => (n === 1 ? bash('echo "child sees [$WHO]"; cd /; export WHO=child') : n === 2 ? bash('echo "child is $WHO in $PWD"') : { text: "done" }),
    );
    const agent = await createAgent({ model: client, cwd: dir, subAgents: {}, sessionFile: join(dir, "main.jsonl") });
    await go(agent, "x");
    await agent.close();
    expect(await readFile(join(dir, "main.jsonl"), "utf8")).toContain("agent sees agent in mine");
    const child = await readFile(join(dir, "main/agents/general-1.jsonl"), "utf8");
    expect(child).toContain("child sees []");
    expect(child).toContain("child is child in /"); // its own state does carry
  });
});

describe("a sub-agent that gets a second task", () => {
  const failing: FauxTurn = { error: new ProviderError("invalid_request", "refused") };
  for (const background of [false, true]) {
    it(`does not hand in the report of the first when the second fails (${background ? "background" : "foreground"})`, async () => {
      const seen: string[] = [];
      const { client } = model(
        (n, request) => {
          seen.push(said(request).join("\n"));
          return n === 1 ? delegate({ message: "one" }) : n === 2 ? delegate({ message: "two", to: "general-1", background }) : { text: "end" };
        },
        (n) => (n === 1 ? { text: "REPORT ONE" } : failing),
      );
      const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {} });
      await go(agent, "x");
      while (agent.pending().watching.length > 0) await sleep(5);
      await sleep(20);
      await go(agent, "and?");
      expect(seen.at(-1)!.split("REPORT ONE")).toHaveLength(2); // once, for the first task
      expect(seen.at(-1)).toContain("gave no written answer");
      await agent.close();
    });
  }

  it("has its turns again for it, and is not given another number of them in silence", async () => {
    const results: string[] = [];
    const { client, count } = model(
      (n, request) => {
        results.push(said(request).at(-1)!);
        return n === 1
          ? delegate({ message: "one", max_turns: 3 })
          : n === 2
            ? delegate({ message: "two", to: "general-1", max_turns: 9 })
            : n === 3
              ? delegate({ message: "two", to: "general-1" })
              : { text: "end" };
      },
      () => work,
    );
    const agent = await createAgent({ model: client, cwd: dir, plugins: [], subAgents: {} });
    await go(agent, "x");
    expect(results[2]).toMatch(/max_turns/);
    expect(count.child).toBe(6);
    await agent.close();
  });
});
