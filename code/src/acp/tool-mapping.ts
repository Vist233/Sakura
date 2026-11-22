// A tool call and its result as ACP shows them: a kind (the icon), a title, the files it touches, a diff for edits, text for output.
// Pure. Paths are made absolute against the session's directory; line numbers are 1-based.
import { resolve } from "node:path";
import type { ToolCall, ToolResult } from "../framework.ts";
import type { ImageBlock, ToolContent, ToolKind, ToolLocation, ToolStatus } from "./types.ts";

/** Longest text kept in a card; the rest is replaced by a note that says how much was cut. */
export const MAX_CARD_TEXT = 20_000;
export const SNAPSHOT_ENTRY = "acp_file_snapshot";
const MAX_TITLE = 120;

export interface FileSnapshot {
  /** Null means known absent; undefined means unavailable. These are complete file versions. */
  before: string | null | undefined;
  after: string | undefined;
}

export interface ToolSnapshot {
  file?: FileSnapshot;
  images?: ImageBlock[];
  omittedImages?: number;
}

export interface CallContext {
  /** The session's directory; relative paths in the arguments are resolved against it. */
  cwd: string;
  snapshot?: ToolSnapshot | undefined;
}

export interface CallCard {
  kind: ToolKind;
  title: string;
  locations: ToolLocation[];
  content: ToolContent[];
  rawInput: unknown;
}

export interface ResultCard {
  status: ToolStatus;
  content: ToolContent[];
  rawOutput: unknown;
}

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined);

export function cut(value: string, max = MAX_CARD_TEXT): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n… (${value.length - max} more characters not shown)`;
}

const oneLine = (value: string): string => {
  const line = value.trim().split("\n")[0] ?? "";
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE)}…` : line;
};

/** A copy of the arguments with every long string cut, so a card never carries a whole file twice. */
export function capped(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return cut(value);
  if (depth > 6) return "[nested too deep]";
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => capped(item, depth + 1));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 100)
        .map(([key, item]) => [key, capped(item, depth + 1)]),
    );
  return value;
}

function kindOf(name: string): ToolKind {
  switch (name) {
    case "read":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "bash":
      return "execute";
    default:
      return /fetch|http|web|url/i.test(name) ? "fetch" : /search|grep|find|glob/i.test(name) ? "search" : "other";
  }
}

const textBlock = (value: string): ToolContent => ({ type: "content", content: { type: "text", text: value } });

export function describeCall(call: ToolCall, context: CallContext): CallCard {
  const args = record(call.args);
  const kind = kindOf(call.name);
  const rawPath = text(args.path);
  const path = rawPath === undefined || rawPath === "" ? undefined : resolve(context.cwd, rawPath);
  const rawInput = capped(call.args);
  switch (call.name) {
    case "read": {
      const offset = positive(args.offset);
      const limit = positive(args.limit);
      const range = offset === undefined ? "" : limit === undefined ? `:${offset}` : `:${offset}-${offset + limit - 1}`;
      return { kind, title: `Read ${rawPath ?? "a file"}${range}`, locations: path ? [{ path, ...(offset ? { line: offset } : {}) }] : [], content: [], rawInput };
    }
    case "write": {
      return { kind, title: `Write ${rawPath ?? "a file"}`, locations: path ? [{ path }] : [], content: [], rawInput };
    }
    case "edit": {
      const edits = Array.isArray(args.edits) ? args.edits.map(record) : [];
      return { kind, title: `Edit ${rawPath ?? "a file"}${edits.length > 1 ? ` (${edits.length} changes)` : ""}`, locations: path ? [{ path }] : [], content: [], rawInput };
    }
    case "bash": {
      const command = text(args.command) ?? "";
      return { kind, title: command === "" ? "Run a command" : oneLine(command), locations: [], content: command === "" ? [] : [textBlock(`$ ${cut(command)}`)], rawInput };
    }
    default:
      return { kind, title: call.name === "tool_call" ? oneLine(text(args.name)?.trim() || call.name) : call.name, locations: path ? [{ path }] : [], content: [], rawInput };
  }
}

/**
 * The card after the tool ended. A failed call carries its error text; a finished edit or write keeps its diff (the update replaces
 * the content, so it is sent again); a command shows its command and its output.
 */
/**
 * What a write or edit changed when no complete file versions are known (a large, binary or unreadable file, or a session
 * from before snapshots). Not a diff card: a client would take a replaced piece for the whole file. The pieces are the
 * call's own arguments, so nothing is guessed.
 */
function changesWithoutDiff(call: ToolCall): string {
  const args = record(call.args);
  const lead = "No full diff: the complete file before and after is not known or is over the card limit.";
  if (call.name === "write") {
    const body = text(args.content);
    return body === undefined ? lead : `${lead} Wrote ${body === "" ? 0 : body.split("\n").length} lines.`;
  }
  const edits = Array.isArray(args.edits) ? args.edits.map(record) : [];
  const pieces = edits.flatMap((edit, index) => {
    const oldText = text(edit.oldText);
    const newText = text(edit.newText);
    if (oldText === undefined || newText === undefined) return [];
    const lines = (prefix: string, value: string) => value.split("\n").map((line) => `${prefix}${line}`);
    return [[`Change ${index + 1} of ${edits.length}:`, ...lines("- ", oldText), ...lines("+ ", newText)].join("\n")];
  });
  return pieces.length === 0 ? lead : cut([`${lead} The replaced text:`, ...pieces].join("\n\n"));
}

export function describeResult(call: ToolCall, result: ToolResult, context: CallContext): ResultCard {
  const output = result.content.flatMap((part) => (part.type === "text" ? [part.text] : part.type === "image" && !context.snapshot?.images ? ["[image]"] : [])).join("\n");
  const status: ToolStatus = result.isError ? "failed" : "completed";
  const shown = output === "" ? [] : [textBlock(cut(output))];
  const start = describeCall(call, context);
  const keep: ToolContent[] = [];
  if (status === "completed" && (call.name === "edit" || call.name === "write")) {
    const { before, after } = context.snapshot?.file ?? {};
    const path = start.locations[0]?.path;
    if (path && before !== undefined && after !== undefined && (before === null || before.length <= MAX_CARD_TEXT) && after.length <= MAX_CARD_TEXT) {
      keep.push({ type: "diff", path, oldText: before, newText: after });
    } else {
      keep.push(textBlock(changesWithoutDiff(call)));
    }
  }
  const lead = call.name === "bash" ? start.content : [];
  const imageBlocks = context.snapshot?.images ?? [];
  const images: ToolContent[] = imageBlocks.map((content) => ({ type: "content", content }));
  const omitted = context.snapshot?.omittedImages ?? 0;
  if (omitted > 0) shown.push(textBlock(`${omitted} image preview(s) omitted: unavailable, unsupported or over the preview limit.`));
  return {
    status,
    content: [...lead, ...keep, ...shown, ...images],
    rawOutput: { text: cut(output), ...(images.length > 0 ? { content: imageBlocks } : {}), ...(result.isError ? { isError: true } : {}) },
  };
}
