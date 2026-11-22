import type { Agent } from "./framework.ts";

export async function undoLastUserMessage(agent: Pick<Agent, "log" | "rewindTo">): Promise<string | undefined> {
  const entries = await agent.log.branch();
  const entry = entries.findLast((entry) => entry.type === "message" && entry.message.role === "user");
  if (entry?.type !== "message") return undefined;
  agent.rewindTo(entry.parentId);
  return entry.message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
