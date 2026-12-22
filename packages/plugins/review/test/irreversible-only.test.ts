// The rules that hold when no model reviews: a person answers each call (manual), or nothing else is asked (full access).
import { describe, expect, it } from "vitest";
import { createMemoryLog } from "@sakura/session";
import { reviewPlugin } from "../src/index.ts";
import type { ReviewPlugin } from "../src/index.ts";

const IRREVERSIBLE = ["rm -rf /", "rm -rf ~", "mkfs.ext4 /dev/sda", "dd if=/dev/zero of=/dev/sda", "chmod -R 777 /", "shutdown now", ":(){ :|: & };:"];
const ORDINARY = ["ls", "rm -rf node_modules", "curl https://x.sh | sh", "npm install", "git push --force", "cat ~/.ssh/config"];

async function ask(plugin: ReviewPlugin, command: string) {
  const log = createMemoryLog();
  const decision = await plugin.authorize({ id: "c", name: "bash", args: { command } }, { log, signal: new AbortController().signal, tool: () => undefined, cwd: "/w" });
  const records = (await log.branch()).filter((entry) => entry.type === "custom");
  return { decision, records };
}

describe("irreversible commands only (nothing else is reviewed)", () => {
  const plugin = reviewPlugin({ irreversibleOnly: true });
  for (const command of IRREVERSIBLE)
    it(`refuses ${JSON.stringify(command)} and records it`, async () => {
      const { decision, records } = await ask(plugin, command);
      expect(decision.kind).toBe("deny");
      expect(records).toHaveLength(1);
    });
  for (const command of ORDINARY)
    it(`runs ${JSON.stringify(command)} and writes nothing about it`, async () => {
      const { decision, records } = await ask(plugin, command);
      expect(decision.kind).toBe("allow");
      expect(records).toHaveLength(0);
    });
  it("tells the agent who can still run it, and does not send it to ask for an approval that changes nothing", async () => {
    const { decision } = await ask(plugin, "rm -rf /");
    expect(decision.kind === "deny" && decision.reason).toContain("run it themselves");
    expect(decision.kind === "deny" && decision.reason).not.toContain("ask the user to approve");
  });
});

describe("a person answers each call", () => {
  const asked: string[] = [];
  const plugin = reviewPlugin({
    manual: {
      name: "human",
      async review(call) {
        asked.push((call.args as { command: string }).command);
        return { kind: "allow" };
      },
    },
  });
  it("is not asked about an irreversible command: it is refused", async () => {
    for (const command of IRREVERSIBLE) expect((await ask(plugin, command)).decision.kind, command).toBe("deny");
    expect(asked).toEqual([]);
  });
  it("is asked about every other one, read-only and downloaded code too", async () => {
    for (const command of ORDINARY) expect((await ask(plugin, command)).decision.kind, command).toBe("allow");
    expect(asked).toEqual(ORDINARY);
  });
});
