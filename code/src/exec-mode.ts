// Non-interactive mode (`exec`): run one prompt to the end, with no screen. Progress goes to stderr, the final reply to
// stdout as Markdown (rendered for a terminal, raw for a pipe), or every event as a JSON line with --json.
import { forgetTasks, leavingNote, runningTasks } from "./background-tasks.ts";
import { writeFile } from "node:fs/promises";
import { renderMarkdown } from "./markdown.ts";
import { createController } from "./session-controller.ts";
import type { ControllerDeps, Surface } from "./session-controller.ts";
import { createTranscript, textOf } from "./transcript.ts";
import { renderBlock, toolHeadline } from "./tui/transcript-view.ts";
import type { Agent, Event, RunResult } from "./framework.ts";
import type { PermissionName } from "./permissions.ts";

export interface Writer {
  write(text: string): unknown;
  columns?: number;
}

export interface ExecOptions {
  prompt: string;
  /** One JSON object per line on stdout. */
  json: boolean;
  /** Render the final Markdown with styles (a terminal) instead of writing it as it is (a pipe). */
  render: boolean;
  /** No progress lines on stderr. */
  quiet: boolean;
  color: boolean;
  outputLastMessage?: string | undefined;
  resume?: string | undefined;
  permissionsOverride?: PermissionName | undefined;
}

export interface ExecDeps {
  controller: Omit<ControllerDeps, "transcript" | "surface">;
  stdout: Writer;
  stderr: Writer;
  /** Called with a function that cancels the run; the caller wires it to SIGINT. */
  onCancelable?: (cancel: () => void) => void;
}

const SILENT_SURFACE: Surface = {
  changed: () => undefined,
  pickSession: async () => undefined,
  clearScreen: () => undefined,
  prefill: () => undefined,
  exit: () => undefined,
};

export function exitCodeFor(result: RunResult): number {
  if (result.reason === "done") return 0;
  if (result.reason === "cancelled") return 130;
  // a limit that was reached (--time-limit) is an outcome of its own: the work may be done or not, and nothing failed
  if (result.reason === "paused" && result.pause === "budget") return 3;
  if (result.reason === "paused") return 2;
  return 1;
}

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** What the sub-agents of the conversation have spent so far. */
async function subAgentUsage(agent: Agent | undefined): Promise<Record<(typeof USAGE_FIELDS)[number], number>> {
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const entry of (await agent?.log.branch()) ?? []) if (entry.type === "usage" && entry.kind === "sub_agent") for (const key of USAGE_FIELDS) total[key] += entry.usage[key];
  return total;
}

export async function runExec(options: ExecOptions, deps: ExecDeps): Promise<number> {
  const transcript = createTranscript();
  // a one-shot run ends with its answer, so nothing could wake it later
  const controller = createController({
    ...deps.controller,
    settings: { ...deps.controller.settings, schedule: { ...deps.controller.settings.schedule, enabled: false } },
    transcript,
    surface: SILENT_SURFACE,
  });
  try {
    await controller.start(options.resume !== undefined ? { resume: options.resume, ...(options.permissionsOverride !== undefined ? { permissionsOverride: options.permissionsOverride } : {}) } : {});
  } catch (error) {
    deps.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
  if (controller.statusInfo().permissions === "manual") {
    await controller.close();
    deps.stderr.write("sakuracode: manual approval needs an interactive terminal or ACP client\n");
    return 2;
  }
  deps.onCancelable?.(() => controller.cancel());

  const meta = controller.currentMeta();
  const info = controller.statusInfo();
  if (options.json)
    deps.stdout.write(`${JSON.stringify({ type: "session", id: meta?.id, provider: info.provider, model: info.model, cwd: info.cwd, permissions: info.permissions, redaction: info.redaction })}\n`);

  let finalMessage = "";
  // what the replies of this run and of its sub-agents cost, as the provider reported it (for scripts and benchmarks that count tokens)
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
  controller.driver.onEvent((event: Event) => {
    if (options.json) deps.stdout.write(`${JSON.stringify(event)}\n`);
    if (event.type === "message_end" && event.message.role === "assistant" && event.message.usage) {
      for (const key of USAGE_FIELDS) usage[key] += event.message.usage[key];
      usage.turns += 1;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const text = textOf(event.message.content);
      if (text.trim() !== "") finalMessage = text;
    }
  });
  // Progress is optional; a warning or an error (a retry, a failure) is always shown.
  transcript.subscribe((change) => {
    if (change.type !== "commit") return;
    const block = change.block;
    if (options.quiet && !(block.kind === "notice" && block.level !== "info")) return;
    if (block.kind === "tool" || block.kind === "notice" || block.kind === "compaction") {
      const view = { width: 120, color: false, cwd: deps.controller.cwd };
      deps.stderr.write(`${block.kind === "tool" ? toolHeadline(block, view) : renderBlock(block, view).join("\n")}\n`);
    }
  });

  const before = await subAgentUsage(controller.current()?.agent);
  let result: RunResult;
  try {
    result = await controller.runPrompt(options.prompt);
  } catch (error) {
    result = { reason: "error", error: (error as Error).message };
  }

  try {
    const after = await subAgentUsage(controller.current()?.agent);
    for (const key of USAGE_FIELDS) usage[key] += after[key] - before[key];
    if (options.json) deps.stdout.write(`${JSON.stringify({ type: "result", ...result, finalMessage, usage })}\n`);
    else if (finalMessage !== "") {
      const text = options.render ? renderMarkdown(finalMessage, { width: Math.min(deps.stdout.columns ?? 100, 120), color: options.color }).join("\n") : finalMessage;
      deps.stdout.write(`${text}\n`);
    }
    if (result.reason === "error") deps.stderr.write(`Error: ${result.error ?? "unknown"}\n`);
    else if (result.reason === "paused" && result.pause === "budget") deps.stderr.write("The run stopped at its limit (--time-limit).\n");
    else if (result.reason === "paused") deps.stderr.write(`The run was paused (${result.pause ?? "unknown"}).\n`);
    else if (result.reason === "cancelled") deps.stderr.write("Cancelled.\n");
    if (options.outputLastMessage) await writeFile(options.outputLastMessage, `${finalMessage}\n`);
    forgetTasks(); // the list is read once at the end, not the one of a moment ago
    const staying = leavingNote(runningTasks(controller.tasksDir()));
    if (staying !== "") deps.stderr.write(`${staying}\n`);
  } finally {
    await controller.close(); // also when writing the answer failed: the browser and the session are closed
  }
  return exitCodeFor(result);
}
