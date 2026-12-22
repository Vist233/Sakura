// What the live area looks like for a given state: progress above, the prompt box, the status line and a popup under it.
// Pure: state in, lines and cursor position out.
import { createPalette, plainTerminalLine, stripAnsi, truncate, wrapAnsi } from "../ansi.ts";
import type { Option } from "../session-controller.ts";
import type { SlashCommand } from "../slash-commands.ts";
import type { PendingMessage } from "../run-driver.ts";
import type { ToolBlock } from "../transcript.ts";
import type { Layout } from "./line-editor.ts";
import { APPROVAL_CHOICES } from "./approval.ts";
import type { ApprovalPrompt } from "./approval.ts";

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const PROMPT = "› ";

export interface PickerState {
  title: string;
  items: readonly Option[];
  index: number;
}

export interface ScreenState {
  width: number;
  color: boolean;
  composer: Layout;
  statusLine: string;
  working: boolean;
  elapsedSeconds: number;
  frame: number;
  runningTools: ToolBlock[];
  streamingTail: string;
  /** Reasoning text arriving now; only its end is shown, on one line. */
  reasoning: string;
  pending: readonly PendingMessage[];
  popup: { commands: SlashCommand[]; index: number } | undefined;
  picker: PickerState | undefined;
  hint: string | undefined;
  approval?: ApprovalPrompt | undefined;
  /** The most rows the composer may take; longer text shows the part around the cursor between "… +N lines" markers. */
  maxComposerRows?: number;
}

export interface LiveView {
  lines: string[];
  cursor: { row: number; col: number };
}

export function composeLive(state: ScreenState): LiveView {
  const pal = createPalette(state.color);
  const width = Math.max(20, state.width);
  const lines: string[] = [];

  if (state.streamingTail.trim() !== "") {
    const tail = wrapAnsi(state.streamingTail.replace(/\s+$/, ""), width - 2).slice(-2);
    for (const line of tail) lines.push(truncate(pal.dim(`  ${line}`), width));
  }
  if (state.reasoning.trim() !== "")
    lines.push(
      truncate(
        pal.dim(
          `  thinking: …${state.reasoning
            .replace(/\s+/g, " ")
            .trim()
            .slice(-Math.max(10, width - 16))}`,
        ),
        width,
      ),
    );
  const spinner = SPINNER[state.frame % SPINNER.length]!;
  for (const tool of state.runningTools.slice(-3)) {
    lines.push(truncate(`${pal.cyan(spinner)} ${pal.bold(tool.name)} ${tool.summary}`, width));
    for (const line of tool.output.slice(-2)) lines.push(truncate(pal.dim(`  ${plainTerminalLine(line)}`), width));
  }
  if (state.working)
    lines.push(truncate(pal.dim(state.approval ? "Waiting for approval · Esc to cancel" : `${spinner} Working (${state.elapsedSeconds}s) · Esc to cancel · Enter to steer · Tab to queue`), width));
  for (const message of state.pending.slice(-3)) lines.push(truncate(pal.dim(`  ↳ ${message.kind === "steer" ? "steering" : "queued"}: ${message.text.replace(/\s+/g, " ")}`), width));
  if (state.hint) lines.push(truncate(pal.yellow(state.hint), width));

  if (state.approval) {
    lines.push(pal.dim("─".repeat(width)));
    lines.push(truncate(pal.bold(`Approve ${state.approval.name}?`), width));
    const first = lines.length;
    for (const [index, choice] of APPROVAL_CHOICES.entries()) {
      const selected = index === state.approval.index;
      const row = `${selected ? "›" : " "} ${choice.label}`;
      lines.push(selected ? pal.rose(row) : row);
    }
    lines.push(truncate(pal.dim("↑/↓ choose · Enter confirm · Esc cancel turn"), width));
    lines.push(pal.dim(truncate(` ${state.statusLine}`, width)));
    return { lines, cursor: { row: first + state.approval.index, col: 0 } };
  }

  if (state.picker) {
    const { picker } = state;
    lines.push(pal.dim("─".repeat(width)));
    lines.push(pal.bold(picker.title) + pal.dim("  ↑/↓ choose · Enter select · Esc cancel"));
    const column = Math.max(...picker.items.filter((item) => item.note).map((item) => item.name.length));
    const first = Math.max(0, Math.min(picker.index - 3, picker.items.length - 8));
    for (let index = first; index < Math.min(picker.items.length, first + 8); index += 1) {
      const { name, note } = picker.items[index]!;
      const text = note ? `${name.padEnd(column)}  ${note}` : name;
      const row = `${index === picker.index ? "›" : " "} ${plainTerminalLine(stripAnsi(text).replace(/\s/g, " "))}`;
      lines.push(truncate(index === picker.index ? pal.cyan(row) : row, width));
    }
    return { lines, cursor: { row: lines.length - 1, col: 0 } };
  }

  lines.push(pal.dim("─".repeat(width)));
  const window = composerWindow(state.composer, state.maxComposerRows ?? 8);
  const composerTop = lines.length;
  if (window.above > 0) lines.push(pal.dim(`  … +${window.above} lines`));
  for (const [index, row] of window.rows.entries()) lines.push(`${index === 0 && window.above === 0 ? pal.bold(pal.cyan(PROMPT)) : "  "}${row}`);
  if (window.below > 0) lines.push(pal.dim(`  … +${window.below} lines`));
  const cursor = { row: composerTop + (window.above > 0 ? 1 : 0) + window.cursorRow, col: PROMPT.length + state.composer.cursorCol };
  lines.push(pal.dim(truncate(` ${state.statusLine}`, width)));
  if (state.popup) {
    const { commands, index } = state.popup;
    const first = Math.max(0, Math.min(index - 2, commands.length - 6));
    for (let position = first; position < Math.min(commands.length, first + 6); position += 1) {
      const command = commands[position]!;
      const row = `${position === index ? "›" : " "} /${command.name.padEnd(12)} ${command.summary}`;
      lines.push(truncate(position === index ? pal.cyan(row) : pal.dim(row), width));
    }
  }
  return { lines, cursor };
}

/** The rows of the composer that fit in `limit` rows (two of them may be taken by "… +N lines" markers), around the cursor. */
export function composerWindow(composer: Layout, limit: number): { rows: string[]; above: number; below: number; cursorRow: number } {
  const total = composer.rows.length;
  if (total <= limit) return { rows: composer.rows, above: 0, below: 0, cursorRow: composer.cursorRow };
  const visible = Math.max(1, limit - 2);
  const start = Math.max(0, Math.min(composer.cursorRow - Math.floor(visible / 2), total - visible));
  return { rows: composer.rows.slice(start, start + visible), above: start, below: total - start - visible, cursorRow: composer.cursorRow - start };
}
