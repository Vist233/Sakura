// Exact details of searching the tools: the order of equal scores, the length of a document in the score, and how many matches by default.
import { describe, expect, it } from "vitest";
import type { Tool } from "@sakura/kernel";
import { rank } from "../src/bm25.ts";
import { searchPlugin } from "../src/search.ts";

describe("ranking", () => {
  it("documents with the same score keep their order, and the better one comes first", () => {
    const order = rank(["alpha beta", "alpha beta", "alpha beta", "alpha"], "alpha").map((entry) => entry.index);
    expect(order[0]).toBe(3); // the shortest document with the word is the best match
    expect(order.slice(1)).toEqual([0, 1, 2]);
  });

  it("the score of a word counts against the average length of the documents (a long document is worth less)", () => {
    const [short, long] = [rank(["alpha", "x y z w"], "alpha")[0]!, rank(["alpha x y z w v u t", "x"], "alpha")[0]!];
    expect(short.score).toBeGreaterThan(long.score);
  });

  it("a single document is compared with its own length (the average of one is not made larger)", () => {
    const [only] = rank(["alpha beta"], "alpha");
    const idf = Math.log(1 + 0.5 / 1.5);
    expect(only!.score).toBeCloseTo((idf * 2.2) / (1 + 1.2 * (1 - 0.75 + (0.75 * 2) / 2)), 10);
  });

  it("the exact score of one word in one document: idf times the saturated count", () => {
    // two documents, one has the word once; k1 1.2, b 0.75; length equal to the average of 1 and 3 words = 2
    const [only] = rank(["alpha", "x y z"], "alpha");
    const idf = Math.log(1 + (2 - 1 + 0.5) / (1 + 0.5));
    const expected = (idf * 1 * 2.2) / (1 + 1.2 * (1 - 0.75 + (0.75 * 1) / 2));
    expect(only!.score).toBeCloseTo(expected, 10);
  });
});

describe("tool_search", () => {
  const tool = (name: string): Tool => ({
    name,
    description: `tool for ${name} alpha`,
    parameters: { type: "object", properties: {} },
    effect: "read",
    execute: async () => ({ content: [{ type: "text", text: name }] }),
  });
  const catalog = Array.from({ length: 8 }, (_, index) => tool(`t${index}`));
  const found = async (options: { limit?: number } = {}) => {
    let search: Tool | undefined;
    const register = (registered: Tool): void => {
      if (registered.name === "tool_search") search = registered;
    };
    searchPlugin({ catalog, ...options }).setup({ registerTool: register } as never);
    const result = await search!.execute({ query: "alpha" }, {} as never);
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
  it("returns 5 matches by default, and as many as were asked for when a number is given", async () => {
    expect(((await found()).match(/^t\d+:/gm) ?? []).length).toBe(5);
    expect(((await found({ limit: 2 })).match(/^t\d+:/gm) ?? []).length).toBe(2);
    expect(((await found({ limit: 20 })).match(/^t\d+:/gm) ?? []).length).toBe(8);
  });
});

describe("the answers of tool_search and tool_call to what cannot be done", () => {
  const registered = () => {
    const tools = new Map<string, Tool>();
    searchPlugin({ catalog: [] }).setup({ registerTool: (tool: Tool) => void tools.set(tool.name, tool) } as never);
    return tools;
  };
  const answer = async (name: string, args: unknown) => {
    const result = await registered()
      .get(name)!
      .execute(args, {} as never);
    return { isError: result.isError === true, text: result.content.map((part) => (part.type === "text" ? part.text : "")).join("") };
  };
  it("an empty query, a call without a name, a name that is not a string and a tool that is not there are errors, each with its reason", async () => {
    expect(await answer("tool_search", { query: "  " })).toEqual({ isError: true, text: "'query' must be a non-empty string." });
    expect(await answer("tool_call", {})).toEqual({ isError: true, text: "'name' must be a string." });
    expect(await answer("tool_call", { name: 7 })).toEqual({ isError: true, text: "'name' must be a string." });
    expect(await answer("tool_call", null)).toEqual({ isError: true, text: "'name' must be a string." });
    expect(await answer("tool_call", { name: "nope" })).toMatchObject({ isError: true, text: expect.stringContaining("There is no tool named 'nope'") });
  });
  it("a search that finds nothing is an answer, not an error", async () => {
    expect(await answer("tool_search", { query: "anything" })).toEqual({ isError: false, text: "No tool matches 'anything'. Try other words." });
  });
});
