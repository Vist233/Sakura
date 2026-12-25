import type { ApprovalDecision, RequestApproval } from "../manual-approval.ts";
import type { KeyEvent } from "./keys.ts";

export const APPROVAL_CHOICES = [
  { decision: "allow", label: "Allow once" },
  { decision: "reject", label: "Reject" },
  { decision: "cancel", label: "Cancel turn" },
] as const;

export interface ApprovalPrompt {
  name: string;
  index: number;
}

export function terminalApproval(options: { print(lines: string[]): void; changed(): void; cancelRun(): void }) {
  let settle: ((decision: ApprovalDecision) => void) | undefined;
  let prompt: ApprovalPrompt | undefined;

  const request: RequestApproval = async (call, signal) => {
    if (signal.aborted) return "cancel";
    const args = JSON.stringify(call.args, null, 2) ?? "null";
    const escapeControls = (value: string) => value.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
    return new Promise((resolve) => {
      const abort = () => settle?.("cancel");
      settle = (decision) => {
        signal.removeEventListener("abort", abort);
        settle = undefined;
        prompt = undefined;
        options.changed();
        resolve(decision);
      };
      signal.addEventListener("abort", abort, { once: true });
      prompt = { name: escapeControls(call.name), index: 0 };
      options.print([`Manual approval for ${prompt.name}`, ...escapeControls(args).split("\n")]);
      options.changed();
    });
  };

  return {
    request,
    state: () => prompt,
    onKey(key: KeyEvent): boolean {
      if (!settle || !prompt) return false;
      if (key.name === "escape" || (key.name === "c" && key.ctrl)) {
        options.cancelRun();
        settle?.("cancel");
      } else if (key.name === "up" || key.name === "down" || key.name === "tab") {
        const step = key.name === "up" || (key.name === "tab" && key.shift) ? -1 : 1;
        prompt = { ...prompt, index: (prompt.index + step + APPROVAL_CHOICES.length) % APPROVAL_CHOICES.length };
        options.changed();
      } else if (key.name === "enter" && !key.ctrl && !key.alt && !key.super) {
        const decision = APPROVAL_CHOICES[prompt.index]!.decision;
        if (decision === "cancel") options.cancelRun();
        settle?.(decision);
      }
      return true;
    },
  };
}
