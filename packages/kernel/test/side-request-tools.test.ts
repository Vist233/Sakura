// A side request (the compaction summary, the goal check) offers the tools only to keep the cached prefix; the reply must not act.
// A model that answers with a tool call anyway must not leave a wrong record behind: a summary made of "let me look first" would replace the history.
import { describe, expect, it } from "vitest";
import type { LlmRequest } from "../src/index.ts";
import { finish, setup, textOf } from "./helpers.ts";

const lastText = (request: LlmRequest) => textOf(request.messages.at(-1)!);
const isSummary = (request: LlmRequest) => lastText(request).startsWith("You are writing a context checkpoint") || lastText(request).startsWith("The conversation above continues");
const isCheck = (request: LlmRequest) => lastText(request).startsWith("You are about to stop.");
const stray = { name: "read_file", args: { path: "a" }, id: "side1" };

describe("a compaction summary that came with a tool call", () => {
  const run = async (summary: { text?: string; toolCalls: (typeof stray)[] }) => {
    const built = setup({ script: (request) => (isSummary(request) ? summary : { text: "answer" }), contextWindow: 1_000_000 });
    for (const question of ["q1", "q2", "q3"]) await finish(built.kernel.run(built.log, question));
    const { result, events } = await finish(built.kernel.run(built.log, undefined, { compact: true }));
    return { built, result, events };
  };

  it("is not stored as the summary, and the history stays", async () => {
    const { built, result } = await run({ text: "Let me read the file first.", toolCalls: [stray] });
    expect(result.reason).toBe("done");
    expect((await built.log.branch()).filter((entry) => entry.type === "compaction")).toHaveLength(0);
    expect((await built.log.project()).map(textOf).join("|")).toContain("q1");
  });

  it("is reported, so a person can see why nothing was compacted", async () => {
    const { events } = await run({ text: "Let me read the file first.", toolCalls: [stray] });
    expect(events.some((event) => event.type === "plugin" && event.name === "compaction")).toBe(true);
  });
});

describe("a goal check that came with a tool call and no checklist", () => {
  it("does not complete the goal; the next readable check does", async () => {
    let checks = 0;
    const script = (request: LlmRequest) => (isCheck(request) ? (++checks <= 2 ? { toolCalls: [stray] } : { text: "- [done] all :: ok" }) : { text: "I think I am done." });
    const built = setup({ script, goal: { objective: "make it work" }, contextWindow: 1_000_000 });
    await finish(built.kernel.run(built.log, "go"));
    expect(built.llm.requests.filter(isCheck)).toHaveLength(3);
    const reminders = (await built.log.project()).filter((message) => message.role === "user" && textOf(message).startsWith("Goal check: the goal is not finished"));
    expect(reminders).toHaveLength(2);
    const goals = (await built.log.branch()).filter((entry) => entry.type === "goal") as unknown as Array<{ goal: { status: string } }>;
    expect(goals.at(-1)?.goal.status).toBe("complete");
  });
});
