// Permission presets: which plugins guard the agent. None of them restricts the working directory.
import { redactionPlugin, reviewPlugin } from "./framework.ts";
import type { LlmClient, Plugin } from "./framework.ts";
import { manualAuthorizer } from "./manual-approval.ts";
import type { RequestApproval } from "./manual-approval.ts";

export const PERMISSION_NAMES = ["auto", "read-only", "strict", "manual", "full-access"] as const;
export type PermissionName = (typeof PERMISSION_NAMES)[number];

export interface PermissionPreset {
  name: PermissionName;
  summary: string;
  review: boolean;
  /** Built-in tools the model gets; undefined means all four. */
  tools: Array<"read" | "write" | "edit" | "bash"> | undefined;
  /** Stop the run after this many refusals in a row; undefined means never. */
  breakerConsecutive: number | undefined;
}

export const PERMISSION_PRESETS: Record<PermissionName, PermissionPreset> = {
  auto: { name: "auto", summary: "every call is reviewed (hard rules, then a reviewer model); refusals go back to the agent", review: true, tools: undefined, breakerConsecutive: undefined },
  "read-only": { name: "read-only", summary: "reviewed, and the agent only gets the read tool", review: true, tools: ["read"], breakerConsecutive: undefined },
  strict: { name: "strict", summary: "reviewed; three refusals in a row pause the run", review: true, tools: undefined, breakerConsecutive: 3 },
  manual: { name: "manual", summary: "ask the user to approve every tool call; irreversible commands are refused", review: true, tools: undefined, breakerConsecutive: undefined },
  "full-access": { name: "full-access", summary: "nothing is reviewed; only irreversible commands are refused", review: false, tools: undefined, breakerConsecutive: undefined },
};

/**
 * Shift+Tab cycles auto, strict, read-only and full-access. Manual is picked explicitly with `/permissions`.
 */
export function nextPermission(current: PermissionName): PermissionName {
  const cycle: PermissionName[] = ["auto", "strict", "read-only", "full-access"];
  const index = cycle.indexOf(current);
  return index === -1 ? "auto" : cycle[(index + 1) % cycle.length]!;
}

export function isPermissionName(value: string): value is PermissionName {
  return (PERMISSION_NAMES as readonly string[]).includes(value);
}

/** The permission preset written to session metadata: every preset is saved except full-access, which resumes as auto. */
export function persistedPermission(mode: PermissionName): PermissionName {
  return mode === "full-access" ? "auto" : mode;
}

/**
 * The permission preset restored when reopening a saved session:
 * an explicit override wins; otherwise the saved preset applies (with full-access always downgraded to auto);
 * legacy metadata with only `manualApproval: true` restores manual; otherwise `fallback` applies.
 */
export function restoredPermission(saved: { permissions?: unknown; manualApproval?: boolean }, fallback: PermissionName, override?: PermissionName | undefined): PermissionName {
  if (override !== undefined) return override;
  if (typeof saved.permissions === "string" && isPermissionName(saved.permissions)) return persistedPermission(saved.permissions);
  if (saved.manualApproval) return "manual";
  return fallback;
}

export interface GuardOptions {
  permissions: PermissionName;
  redaction: boolean;
  /** The model that judges calls when review is on. */
  reviewLlm: LlmClient;
  requestApproval?: RequestApproval | undefined;
}

export interface Guards {
  /** Plugins to add after the core plugins. */
  plugins: Plugin[];
  /** The model client the reviewer should use (wrapped by redaction when that is on). */
  reviewClient: LlmClient;
  tools: PermissionPreset["tools"];
}

/**
 * The plugins for a permission preset and the redaction switch. Redaction is added first so that the reviewer's own requests are masked too.
 * Full access reviews nothing, but like every preset it refuses irreversible commands; redaction is off unless asked for.
 */
export function buildGuards(options: GuardOptions): Guards {
  const preset = PERMISSION_PRESETS[options.permissions];
  const plugins: Plugin[] = [];
  const redaction = options.redaction ? redactionPlugin() : undefined;
  if (redaction) plugins.push(redaction);
  const reviewClient = redaction ? redaction.wrap(options.reviewLlm) : options.reviewLlm;
  if (options.permissions === "manual") {
    plugins.push(reviewPlugin({ manual: manualAuthorizer(options.requestApproval) }));
  } else if (preset.review) {
    plugins.push(reviewPlugin({ llm: reviewClient, directoryRules: false, ...(preset.breakerConsecutive !== undefined ? { breaker: { consecutive: preset.breakerConsecutive } } : {}) }));
  } else {
    plugins.push(reviewPlugin({ irreversibleOnly: true }));
  }
  return { plugins, reviewClient, tools: preset.tools };
}
