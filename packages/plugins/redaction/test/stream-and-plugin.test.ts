import { describe, expect, it } from "vitest";
import { createKernel } from "@sakura/kernel";
import type { Environment, LlmEvent, LlmRequest, Message, Tool } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { createFauxClient, createRng } from "@sakura/testing";
import { createEngine } from "../src/engine.ts";
import { redactionPlugin } from "../src/index.ts";
import { createRestorer } from "../src/restore.ts";

import { awsAccessKey, githubToken } from "./fixtures.ts";

const env = {
  cwd: "/w",
  resolve: (p: string) => p,
  readFile: async () => new Uint8Array(),
  writeFile: async () => undefined,
  stat: async () => undefined,
  list: async () => [],
  exec: async () => ({ exitCode: 0, output: "", timedOut: false }),
  spawn: () => {
    throw new Error("n/a");
  },
  dispose: async () => undefined,
} as Environment;
const range = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => index + 1 + offset);
const textOf = (message: Message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
const SECRET = githubToken(1);
const SECRET2 = awsAccessKey;

function restoreAll(pieces: string[], engine = createEngine({ key: "k" })): { text: string; engine: ReturnType<typeof createEngine> } {
  const restorer = createRestorer(engine.restore);
  const out: LlmEvent[] = [];
  for (const piece of pieces) out.push(...restorer.push({ type: "text_delta", delta: piece }));
  out.push(...restorer.flush());
  return { text: out.map((event) => (event.type === "text_delta" ? event.delta : "")).join(""), engine };
}

describe("streaming restore", () => {
  const engine = createEngine({ key: "k" });
  const placeholder = engine.mask(SECRET);
  const sentence = `Use ${placeholder} for the login, then ${engine.mask(SECRET2)} for the cloud. Braces { and {{ and {{NOPE}} stay.`;
  const expected = `Use ${SECRET} for the login, then ${SECRET2} for the cloud. Braces { and {{ and {{NOPE}} stay.`;

  for (let cut = 1; cut < sentence.length; cut++) {
    it(`restores when the text is split after character ${cut}`, () => {
      expect(restoreAll([sentence.slice(0, cut), sentence.slice(cut)], engine).text).toBe(expected);
    });
  }
  for (const seed of range(30)) {
    it(`restores when the text is cut into many random pieces (seed ${seed})`, () => {
      const rng = createRng(seed);
      const pieces: string[] = [];
      for (let index = 0; index < sentence.length; ) {
        const size = rng.int(1, 9);
        pieces.push(sentence.slice(index, index + size));
        index += size;
      }
      expect(restoreAll(pieces, engine).text).toBe(expected);
    });
  }
  it("one character at a time", () => {
    expect(restoreAll([...sentence], engine).text).toBe(expected);
  });
  it("text that ends in the middle of a placeholder is released at the end", () => {
    expect(restoreAll(["almost {{GITHUB_PAT_0123"], engine).text).toBe("almost {{GITHUB_PAT_0123");
  });
  it("text without braces passes straight through without waiting", () => {
    const restorer = createRestorer(engine.restore);
    expect(restorer.push({ type: "text_delta", delta: "plain text" })).toEqual([{ type: "text_delta", delta: "plain text" }]);
  });
  it("holds back only a possible beginning", () => {
    const restorer = createRestorer(engine.restore);
    expect(restorer.push({ type: "text_delta", delta: "see {{GITHUB" })).toEqual([{ type: "text_delta", delta: "see " }]);
    expect(restorer.push({ type: "text_delta", delta: "!" })).toEqual([{ type: "text_delta", delta: "{{GITHUB!" }]);
  });
  it("restores the arguments of tool calls, deeply", () => {
    const restorer = createRestorer(engine.restore);
    const [event] = restorer.push({ type: "tool_call", call: { id: "c", name: "bash", args: { command: `curl -H "Authorization: ${placeholder}"`, nested: { list: [placeholder, 5] } } } });
    expect(event).toEqual({ type: "tool_call", call: { id: "c", name: "bash", args: { command: `curl -H "Authorization: ${SECRET}"`, nested: { list: [SECRET, 5] } } } });
  });
  it("leaves reasoning, usage and done events alone", () => {
    const restorer = createRestorer(engine.restore);
    for (const event of [
      { type: "reasoning_delta", delta: placeholder },
      { type: "usage", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      { type: "done", stop: "stop" },
    ] as LlmEvent[]) {
      expect(restorer.push(event)).toEqual([event]);
    }
  });
});

interface Harness {
  requests: LlmRequest[];
  log: ReturnType<typeof createMemoryLog>;
  run(input?: string): Promise<{ reason: string; error?: string }>;
  executed: string[];
  plugin: ReturnType<typeof redactionPlugin>;
}
function harness(script: Parameters<typeof createFauxClient>[0], options: Parameters<typeof redactionPlugin>[0] = { key: "k" }): Harness {
  const executed: string[] = [];
  const bash: Tool = {
    name: "bash",
    description: "",
    parameters: { type: "object" },
    effect: "exec",
    execute: async (args) => {
      executed.push((args as { command: string }).command);
      return { content: [{ type: "text", text: `output mentions ${SECRET2}` }] };
    },
  };
  const llm = createFauxClient(script);
  const plugin = redactionPlugin(options);
  const kernel = createKernel({ llm, env, system: "You are an agent.", tools: [bash], plugins: [plugin], compaction: false, now: () => 1 });
  const log = createMemoryLog();
  return {
    requests: llm.requests,
    log,
    executed,
    plugin,
    async run(input = "go") {
      const handle = kernel.run(log, input);
      for await (const _event of handle.events) void _event;
      return handle.result;
    },
  };
}
const allText = (request: LlmRequest) => JSON.stringify(request);

describe("redaction plugin with the kernel", () => {
  for (const seed of range(10)) {
    it(`the model never sees a secret from the user (seed ${seed})`, async () => {
      const h = harness([{ text: "noted" }]);
      await h.run(`my token is ${SECRET}, please remember it (${seed})`);
      expect(allText(h.requests[0]!)).not.toContain(SECRET);
      expect(textOf(h.requests[0]!.messages[0]!)).toMatch(/my token is \{\{GITHUB_PAT_[0-9a-f]{8}\}\}/);
    });
  }

  it("a simple password the model used in a command and named in its reply does not come back bare", async () => {
    const line = "DB_PASSWORD=monkey";
    const placeholder = createEngine({ key: "k" }).mask(line).split("=")[1];
    const h = harness([{ text: `I use ${placeholder} now`, toolCalls: [{ name: "bash", args: { command: `mysql -uroot -p${placeholder}` } }] }, { text: "done" }]);
    await h.run(line);
    expect(h.executed).toEqual(["mysql -uroot -pmonkey"]);
    expect(allText(h.requests[1]!)).not.toContain("monkey");
    expect(allText(h.requests[1]!)).toContain(`mysql -uroot -p${placeholder}`);
    // the reviewer is shown the command as JSON inside its own text
    expect(h.plugin.scrub('arguments: {"command":"mysql -uroot -pmonkey"}')).toBe(`arguments: {"command":"mysql -uroot -p${placeholder}"}`);
  });
  it("switched off, a secret that was hidden before is found after an empty field too", () => {
    const plugin = redactionPlugin({ key: "k" });
    plugin.scrub("B_PASSWORD=monkey1");
    plugin.on = false;
    expect(plugin.scrub("db_pass" + "word= b_pass" + "word=monkey1 z")).not.toContain("monkey1");
  });
  describe("what a request looks like when it is sent", () => {
    const SECRET = ["Zq7vB2", "mK9xTr"].join("");
    const NAMED = `DB_${["PASS", "WORD"].join("")}=${SECRET}`;
    const sender =
      (plugin: ReturnType<typeof redactionPlugin>) =>
      (...texts: string[]) => {
        let sent = "";
        const llm = {
          model: "m",
          stream: (request: unknown) => {
            sent = JSON.stringify(request);
          },
        };
        const messages = texts.map((text) => ({ role: "user", content: [{ type: "text", text }] }));
        plugin.wrap(llm as never).stream({ system: "s", messages, tools: [] } as never, undefined as never);
        return sent;
      };

    it("hides a secret in a text before the one that names it, in every request", () => {
      const send = sender(redactionPlugin({ key: "k" }));
      send("a small request first, as the summary of a compaction");
      expect(send(`connecting with ${SECRET}`, NAMED)).not.toContain(SECRET);
    });

    it("a text keeps the form it was sent in, however many come after it", () => {
      const send = sender(redactionPlugin({ key: "k" }));
      const early = `saw ${SECRET} in the output`;
      send(early);
      expect(send(early, NAMED, ...Array.from({ length: 6000 }, (_, n) => `line ${n}`))).toContain(early);
      expect(send(early, NAMED)).toContain(early);
    });

    it("a text that was only scrubbed, for a log, is not taken for one that was sent", () => {
      const plugin = redactionPlugin({ key: "k" });
      const send = sender(plugin);
      expect(plugin.scrub(`saw ${SECRET}`)).toContain(SECRET);
      send("hello");
      expect(send(`saw ${SECRET}`, NAMED)).not.toContain(SECRET);
    });

    it("a reply that arrives while it is switched off is hidden once it is on again", () => {
      const plugin = redactionPlugin({ key: "k" });
      let hook: (request: unknown) => { request: unknown; transform: { push(event: unknown): unknown } } = () => {
        throw new Error("no hook");
      };
      plugin.setup({
        on: (_name: string, handler: typeof hook) => {
          hook = handler;
        },
      } as never);
      const request = (...texts: string[]) => ({ system: "s", tools: [], messages: texts.map((text) => ({ role: "user", content: [{ type: "text", text }] })) });
      const other = NAMED.replace(SECRET, ["Hw4nC8", "pL3yUe"].join(""));
      const first = hook(request(NAMED));
      const placeholder = /\{\{[A-Z0-9_]+_[0-9a-f]{8}\}\}/.exec(JSON.stringify((first.request as { messages: unknown }).messages))![0];
      plugin.on = false;
      first.transform.push({ type: "tool_call", call: { id: "c", name: "t", args: { text: `A=${placeholder}\n${other}` } } });
      plugin.on = true;
      expect(JSON.stringify(hook(request(NAMED, `A=${SECRET}\n${other}`)).request)).not.toContain(["Hw4nC8", "pL3yUe"].join(""));
    });

    it("switches, requests of two clients and late replies in any order: what was sent changes only by switching on, nothing hidden goes out bare", () => {
      type Hooked = { request: { messages: unknown[] }; transform: { push(event: unknown): Array<{ call: { args: { text: string } } }> } };
      let seed = 7;
      const below = (n: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      for (let round = 0; round < 200; round++) {
        const plugin = redactionPlugin({ key: "k" });
        const review = sender(plugin);
        let hook: (request: unknown) => Hooked = () => {
          throw new Error("no hook");
        };
        plugin.setup({
          on: (_name: string, handler: typeof hook) => {
            hook = handler;
          },
        } as never);
        const secrets = Array.from({ length: 3 }, (_, i) => `Zq${i}vB2mK${below(9)}xTr`);
        const named = (secret: string) => NAMED.replace(SECRET, secret);
        const texts: string[] = [];
        const hidden = new Set<string>();
        let before: string[] = [];
        let reply: Hooked["transform"] | undefined;
        let mayBeBare = true; // something went out or came in while off: the next request sent switched on hides everything again
        let hiddenAgain = false; // that request was one of the reviewer
        for (let step = 0; step < 40; step++) {
          const secret = secrets[below(3)]!;
          const where = `round ${round}, step ${step}`;
          const action = below(8);
          if (action === 0) plugin.on = !plugin.on;
          else if (action === 1) texts.push(named(secret));
          else if (action === 2) texts.push(`saw ${secret} at ${step}`);
          else if (action === 3) texts.push(`line ${step}`);
          else if (action === 4) {
            // the reviewer asks about something of the conversation, between two requests of the agent
            const asked = review(`review ${step}: ${texts.at(-1) ?? ""}`);
            for (const one of hidden) expect(asked, where).not.toContain(one);
            if (plugin.on && mayBeBare) hiddenAgain = true;
            mayBeBare = !plugin.on;
          } else if (action === 5 && reply) {
            // the reply to an earlier request arrives now, however the switch stands
            const placeholder = /\{\{[A-Z0-9_]+_[0-9a-f]{8}\}\}/.exec(before.join())?.[0] ?? "nothing";
            const [event] = reply.push({ type: "tool_call", call: { id: "c", name: "t", args: { text: `run ${placeholder} ${step}\n${named(secret)}` } } });
            texts.push(event!.call.args.text);
            if (!plugin.on && placeholder !== "nothing") mayBeBare = true; // without a placeholder it is a new text like any other
          } else {
            const sent = hook({ system: "s", tools: [], messages: texts.map((text) => ({ role: "user", content: [{ type: "text", text }] })) });
            const messages = sent.request.messages.map((message) => JSON.stringify(message));
            reply = sent.transform;
            const now = plugin.on && mayBeBare;
            if (!now && !hiddenAgain) expect(messages.slice(0, before.length), where).toEqual(before);
            // a value that went out before anything named it stays as it was sent, until everything is hidden again
            if (hiddenAgain) for (const one of hidden) expect(messages.join(), where).not.toContain(one);
            if (plugin.on) for (const one of secrets) if (texts.some((text) => text.includes(named(one)))) hidden.add(one);
            const fresh = messages.slice(now ? 0 : before.length).join();
            for (const one of hidden) expect(fresh, where).not.toContain(one);
            before = messages;
            hiddenAgain = false;
            mayBeBare = !plugin.on;
          }
        }
      }
    });

    it("a simple value the model wrote as a placeholder stays hidden among more than 5000 texts", () => {
      const plugin = redactionPlugin({ key: "k" });
      let hook: (request: unknown) => { request: unknown; transform: { push(event: unknown): unknown } } = () => {
        throw new Error("no hook");
      };
      plugin.setup({
        on: (_name: string, handler: typeof hook) => {
          hook = handler;
        },
      } as never);
      const simple = ["mon", "key"].join("");
      const named = { role: "user", content: [{ type: "text", text: NAMED.replace(SECRET, simple) }] };
      const first = hook({ system: "s", messages: [named], tools: [] });
      const placeholder = /\{\{[A-Z0-9_]+_[0-9a-f]{8}\}\}/.exec(JSON.stringify((first.request as { messages: unknown }).messages))![0];
      first.transform.push({ type: "tool_call", call: { id: "c", name: "t", args: { value: placeholder } } });
      const call = { role: "assistant", content: [{ type: "tool_call", id: "c", name: "t", args: { value: simple } }] };
      const many = Array.from({ length: 6000 }, (_, n) => ({ role: "user", content: [{ type: "text", text: `line ${n}` }] }));
      const request = { system: "s", messages: [named, call, ...many], tools: [] };
      const sent = JSON.stringify(hook(request).request);
      expect(sent).not.toContain(simple);
      expect(JSON.stringify(hook(request).request)).toBe(sent);
    });

    it("switched on and failing, it leaves nothing behind", () => {
      let broken = true;
      const accept = () => {
        if (broken) throw new Error("broken rule");
        return true;
      };
      const plugin = redactionPlugin({ key: "k", rules: [{ id: "r", regex: /boom\w+/dg, secretGroup: 0, entropy: 0, keywords: [], accept }] });
      const send = sender(plugin);
      plugin.on = false;
      const before = send("first", "boomboom");
      plugin.on = true;
      expect(() => send("first", "boomboom")).toThrow("broken rule");
      plugin.on = false;
      broken = false;
      expect(send("first", "boomboom")).toBe(before);
    });
  });

  it("the log keeps the real text", async () => {
    const h = harness([{ text: "noted" }]);
    await h.run(`token ${SECRET}`);
    expect(textOf((await h.log.project())[0]!)).toContain(SECRET);
  });

  it("explains placeholders in the system prompt", async () => {
    const h = harness([{ text: "ok" }]);
    await h.run("hi");
    expect(h.requests[0]!.system.startsWith("You are an agent.")).toBe(true);
    expect(h.requests[0]!.system).toContain("{{KIND_xxxxxxxx}}");
    expect(h.requests[0]!.system).toContain("copy the placeholder exactly");
  });

  it("a command that uses a placeholder runs with the real value", async () => {
    const h = harness((request) => {
      if (request.messages.at(-1)!.role === "tool") return { text: "done" };
      const placeholder = textOf(request.messages[0]!).match(/\{\{[A-Z0-9_]+\}\}|\{\{[A-Z0-9_]+_[0-9a-f]{8}\}\}/)![0];
      return { toolCalls: [{ name: "bash", args: { command: `echo ${placeholder}` }, id: "c" }] };
    });
    await h.run(`my token is ${SECRET}; echo it`);
    expect(h.executed).toEqual([`echo ${SECRET}`]);
    const call = (await h.log.project()).find((message) => message.role === "assistant")!.content.find((part) => part.type === "tool_call");
    expect(call).toMatchObject({ args: { command: `echo ${SECRET}` } });
  });

  it("tool output with a secret is masked in the next request, and the log keeps the real output", async () => {
    const h = harness([{ toolCalls: [{ name: "bash", args: { command: "env" }, id: "c" }] }, { text: "done" }]);
    await h.run("show me the environment");
    const second = h.requests[1]!;
    expect(allText(second)).not.toContain(SECRET2);
    expect(textOf(second.messages.find((message) => message.role === "tool")!)).toMatch(/output mentions \{\{AWS_ACCESS_TOKEN_[0-9a-f]{8}\}\}/);
    expect(textOf((await h.log.project()).find((message) => message.role === "tool")!)).toContain(SECRET2);
  });

  it("the model's text reply gets real values back, even when streamed in small pieces", async () => {
    const h = harness((request) => ({ text: `The value was ${textOf(request.messages[0]!).match(/\{\{[A-Z0-9_]+_[0-9a-f]{8}\}\}/)![0]}.`, chunkSize: 3 }));
    await h.run(`secret ${SECRET}`);
    expect(textOf((await h.log.project()).at(-1)!)).toBe(`The value was ${SECRET}.`);
  });

  it("earlier parts of the request stay byte for byte the same in later requests", async () => {
    const h = harness([{ text: "one" }, { text: "two" }, { text: "three" }]);
    await h.run(`first ${SECRET}`);
    await h.run(`second ${SECRET2}`);
    await h.run("third");
    const [a, b, c] = h.requests;
    expect(JSON.stringify(b!.messages.slice(0, a!.messages.length + 1)).startsWith(JSON.stringify(a!.messages).slice(0, -1))).toBe(true);
    expect(JSON.stringify(c!.messages).startsWith(JSON.stringify(b!.messages).slice(0, -1))).toBe(true);
  });

  it("the same secret keeps the same placeholder across requests", async () => {
    const h = harness([{ text: "one" }, { text: "two" }]);
    await h.run(`a ${SECRET}`);
    await h.run(`b ${SECRET}`);
    const first = textOf(h.requests[1]!.messages[0]!).match(/\{\{[A-Z0-9_]+\}\}/)?.[0] ?? textOf(h.requests[1]!.messages[0]!).match(/\{\{[^}]+\}\}/)![0];
    expect(textOf(h.requests[1]!.messages[2]!)).toContain(first);
  });

  it("masks secrets inside tool call arguments of earlier turns", async () => {
    const h = harness([{ toolCalls: [{ name: "bash", args: { command: `curl -H 'Authorization: ${SECRET}' https://api.example.com` }, id: "c" }] }, { text: "done" }]);
    await h.run("call the api");
    expect(allText(h.requests[1]!)).not.toContain(SECRET);
  });

  it("fails closed: if scanning breaks, nothing is sent and the run ends with an error", async () => {
    const broken = [
      {
        id: "boom",
        regex: {
          [Symbol.matchAll]() {
            throw new Error("scanner crashed");
          },
          lastIndex: 0,
        } as unknown as RegExp,
        secretGroup: 0,
        entropy: 0,
        keywords: [],
      },
    ];
    const h = harness([{ text: "should never be asked" }], { key: "k", rules: broken });
    const result = await h.run(`secret ${SECRET} with enough text to scan`);
    expect(result.reason).toBe("error");
    expect(result.error).toContain("request was not sent");
    expect(h.requests).toHaveLength(0);
  });

  it("scrub and restore work outside a request, for logs", () => {
    const plugin = redactionPlugin({ key: "k" });
    const scrubbed = plugin.scrub(`log line with ${SECRET}`);
    expect(scrubbed).not.toContain(SECRET);
    expect(plugin.restore(scrubbed)).toBe(`log line with ${SECRET}`);
  });

  it("plain conversations are unchanged apart from the system prompt addition", async () => {
    const h = harness([{ text: "hello there" }]);
    await h.run("what is two plus two?");
    expect(h.requests[0]!.messages.map(textOf)).toEqual(["what is two plus two?"]);
  });
});
