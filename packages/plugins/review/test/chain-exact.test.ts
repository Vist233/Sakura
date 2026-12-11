// Exact details of the chain of checks: when a failed check is marked as technical (the action was not judged), and that a deny that is not technical is not marked.
import { describe, expect, it } from "vitest";
import type { Authorizer } from "../src/chain.ts";
import { runChain } from "../src/chain.ts";
import { createMemoryLog } from "@sakura/session";

const context = () => ({ log: createMemoryLog(), signal: new AbortController().signal, tool: () => undefined });
const call = { id: "c", name: "bash", args: { command: "ls" } };
const check = (name: string, review: Authorizer["review"]): Authorizer => ({ name, review });

describe("the answer of a chain", () => {
  it("a check that fails is a deny marked as technical (the action was not judged: trying again is fine), and names the check", async () => {
    const result = await runChain(
      [
        check("broken", async () => {
          throw new Error("no answer");
        }),
      ],
      call,
      context(),
    );
    expect(result).toMatchObject({ kind: "deny", decidedBy: "broken", technical: true });
    expect(result.reason).toContain("The safety check 'broken' failed");
  });

  it("a deny that is a decision is not marked as technical; one that the check itself marks as technical stays marked", async () => {
    const decided = await runChain([check("rules", async () => ({ kind: "deny", reason: "not allowed" }))], call, context());
    expect(decided).toMatchObject({ kind: "deny", reason: "not allowed", decidedBy: "rules" });
    expect("technical" in decided).toBe(false);
    const technical = await runChain([check("model", async () => ({ kind: "deny", reason: "unreadable answer", technical: true }))], call, context());
    expect(technical).toMatchObject({ kind: "deny", technical: true });
  });

  it("the first answer that is not pass wins, and the checks after it are not asked", async () => {
    let asked = false;
    const result = await runChain(
      [
        check("first", async () => ({ kind: "pass" })),
        check("second", async () => ({ kind: "allow", reason: "fine" })),
        check("third", async () => {
          asked = true;
          return { kind: "deny", reason: "late" };
        }),
      ],
      call,
      context(),
    );
    expect(result).toMatchObject({ kind: "allow", reason: "fine", decidedBy: "second" });
    expect(asked).toBe(false);
  });
});
