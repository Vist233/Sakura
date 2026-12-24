// The interactive session: connects the terminal (keys in, painted lines out) to the session controller.
// Everything that decides what a line means lives in the controller; everything about how it looks lives in the views.
import { runningTasks, tasksReport } from "../background-tasks.ts";
import { pastedImagePath } from "../images.ts";
import { complete } from "../slash-commands.ts";
import type { SlashCommand } from "../slash-commands.ts";
import { createController } from "../session-controller.ts";
import type { ControllerDeps, Option, StartOptions, Surface } from "../session-controller.ts";
import { formatStatusLine } from "../status-line.ts";
import { createTranscript } from "../transcript.ts";
import type { Block } from "../transcript.ts";
import { sessionLabel } from "../session-store.ts";
import { createKeyDecoder } from "./keys.ts";
import { terminalApproval } from "./approval.ts";
import type { KeyEvent } from "./keys.ts";
import { createLineEditor } from "./line-editor.ts";
import { createIdleCompaction } from "../idle-compaction.ts";
import { createLiveRegion } from "./live-region.ts";
import type { OutputStream } from "./live-region.ts";
import { composeLive } from "./screen.ts";
import type { PickerState } from "./screen.ts";
import { renderBanner, renderBlock, spacingBetween } from "./transcript-view.ts";

export interface TuiInput {
  on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  setEncoding?(encoding: "utf8"): unknown;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
}

export interface TuiOutput extends OutputStream {
  on?(event: "resize", listener: () => void): unknown;
}

export interface TuiOptions {
  controller: Omit<ControllerDeps, "transcript" | "surface">;
  start: StartOptions;
  stdin: TuiInput;
  stdout: TuiOutput;
  color: boolean;
  version: string;
  initialPrompt?: string | undefined;
}

const EXIT_CONFIRM_MS = 2000;

export async function runTui(options: TuiOptions): Promise<number> {
  const { stdin, stdout, color } = options;
  const transcript = createTranscript();
  const live = createLiveRegion(stdout, { pinned: true });
  const editor = createLineEditor();
  const decoder = createKeyDecoder();
  const width = () => Math.max(30, stdout.columns ?? 80);

  let picker: (PickerState & { resolve(index: number | undefined): void }) | undefined;
  let popupIndex = 0;
  let popupDismissedFor: string | undefined;
  let hint: string | undefined;
  let hintTimer: NodeJS.Timeout | undefined;
  let frame = 0;
  let workStartedAt = Date.now();
  let lastCtrlC = 0;
  let lastEscape = 0;
  let paintTimer: NodeJS.Timeout | undefined;
  let finished = false;
  let finish!: (code: number) => void;
  const done = new Promise<number>((resolve) => (finish = resolve));
  let lastPrinted: Block | undefined;
  let askedAboutTasks: string | undefined; // the tasks it was asked about: a different set asks again

  const surface: Surface = {
    changed: () => schedulePaint(),
    pickSession(sessions) {
      const rows = sessions.map((item) => ({
        name: `${new Date(item.updatedAt).toISOString().slice(0, 16).replace("T", " ")}  ${item.id.slice(0, 8)}  ${sessionLabel(item)}`,
      }));
      return pick("Resume a session", rows, 0).then((index) => (index === undefined ? undefined : sessions[index]));
    },
    choose: pick,
    clearScreen() {
      stdout.write("\u001b[2J\u001b[3J\u001b[H");
      live.cleared();
      lastPrinted = undefined;
    },
    prefill: (text) => editor.set(text),
    typing: () => editor.value() !== "" || picker !== undefined,
    exit: () => leave(),
  };
  const approval = terminalApproval({ print: (lines) => live.print(lines), changed: schedulePaint, cancelRun: () => controller.cancel() });
  const controller = createController({ ...options.controller, startWithoutKey: true, transcript, surface, requestApproval: approval.request });

  /** Leaving with background tasks running says so once, and the second try leaves: they keep running, and /tasks stop all stops them first. */
  function leave() {
    const tasks = runningTasks(controller.tasksDir());
    const asked = tasks.map((task) => task.id).join(",");
    if (tasks.length > 0 && askedAboutTasks !== asked) {
      askedAboutTasks = asked;
      lastCtrlC = Date.now(); // the next Ctrl-C right after the question leaves
      live.print(["", ...tasksReport(tasks).split("\n"), "", "Leave again to keep them running, or run /tasks stop all first."]);
      return;
    }
    finish(0);
  }

  function pick(title: string, items: readonly Option[], index: number): Promise<number | undefined> {
    return new Promise((resolve) => {
      picker = { title, items, index, resolve };
      schedulePaint();
    });
  }

  // ----- painting -----

  let popupFor = ""; // the text the selected row belongs to: other text starts at its first row
  const popupCommands = (): SlashCommand[] => {
    const value = editor.value();
    if (value !== popupFor) popupIndex = 0;
    popupFor = value;
    return picker || value === popupDismissedFor ? [] : complete(value);
  };

  function paint() {
    paintTimer = undefined;
    if (finished) return;
    const state = transcript.state();
    const commands = popupCommands();
    popupIndex = Math.min(popupIndex, Math.max(0, commands.length - 1));
    const view = composeLive({
      width: width(),
      color,
      composer: editor.layout(width() - 3),
      statusLine: formatStatusLine(controller.statusInfo(), width() - 2, color),
      working: controller.driver.working,
      elapsedSeconds: Math.floor((Date.now() - workStartedAt) / 1000),
      frame,
      runningTools: state.running,
      streamingTail: state.pending,
      reasoning: state.reasoning,
      pending: controller.pending(),
      popup: commands.length > 0 ? { commands, index: popupIndex } : undefined,
      picker,
      hint,
      approval: approval.state(),
      maxComposerRows: Math.max(3, Math.min(8, Math.floor((stdout.rows ?? 24) / 3))),
    });
    live.setLive(view.lines, view.cursor);
  }

  function schedulePaint() {
    paintTimer ??= setTimeout(paint, 16);
  }

  function printBlock(block: Block) {
    const spacing = spacingBetween(lastPrinted, block);
    lastPrinted = block;
    live.print([...Array<string>(spacing).fill(""), ...renderBlock(block, { width: width(), color, cwd: options.controller.cwd })]);
  }

  const { settings } = options.controller;
  const idle = createIdleCompaction({
    enabled: settings.autoCompactIdle,
    idleMs: settings.cacheTtlMinutes * 60_000,
    retryMs: Math.min(30_000, settings.cacheTtlMinutes * 60_000),
    busy: () => controller.driver.working,
    typing: () => editor.value() !== "" || picker !== undefined,
    compact: () => controller.compactIdle(settings.autoCompactMinTokens, settings.cacheTtlMinutes),
  });
  idle.touch();

  controller.driver.onChange(() => {
    if (controller.driver.working) workStartedAt = Date.now();
    idle.touch();
    schedulePaint();
  });
  const spinner = setInterval(() => {
    if (!controller.driver.working) return;
    frame += 1;
    schedulePaint();
  }, 100);

  function showHint(text: string) {
    hint = text;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      hint = undefined;
      schedulePaint();
    }, EXIT_CONFIRM_MS);
    schedulePaint();
  }

  // ----- keys -----

  function submitLine(mode: "steer" | "queue") {
    let text = editor.value();
    const selected = popupCommands()[popupIndex];
    if (selected?.needsArgument) {
      editor.set(`/${selected.name} `);
      return showHint(selected.usage);
    }
    if (selected) text = `/${selected.name}`;
    if (text.trim() === "") return;
    const typed = text === editor.value();
    const toSend = typed ? editor.expanded() : text;
    if (mode === "queue" && !controller.driver.working) mode = "steer";
    editor.remember(text);
    editor.clear();
    popupIndex = 0;
    void controller.submit(toSend, mode).catch((error: Error) => transcript.add({ kind: "notice", level: "error", text: error.message }));
  }

  function onPickerKey(key: KeyEvent) {
    const current = picker!;
    if (key.name === "up") current.index = Math.max(0, current.index - 1);
    else if (key.name === "down") current.index = Math.min(current.items.length - 1, current.index + 1);
    else if (key.name === "enter") {
      picker = undefined;
      current.resolve(current.index);
    } else if (key.name === "escape" || (key.name === "c" && key.ctrl)) {
      picker = undefined;
      current.resolve(undefined);
    }
  }

  function onKey(key: KeyEvent) {
    if (approval.onKey(key)) return;
    if (picker) return onPickerKey(key);
    const commands = popupCommands();
    if (commands.length > 0 && (key.name === "up" || key.name === "down")) {
      popupIndex = (popupIndex + (key.name === "down" ? 1 : commands.length - 1)) % commands.length;
      return;
    }
    // a dropped or pasted image file becomes an @mention, which attaches it
    const dropped = key.name === "paste" ? pastedImagePath(key.text ?? "", options.controller.cwd) : undefined;
    const action = editor.handle(dropped ? { name: "paste", text: `@${dropped} ` } : key);
    if (action === "shift-tab") {
      // the command popup uses Tab; Shift+Tab never changes the mode while it is open
      if (commands.length === 0) void controller.cyclePermissions().catch((error: Error) => showHint(error.message));
      return;
    }
    if (action === "submit") submitLine("steer");
    else if (action === "queue") submitLine("queue");
    else if (action === "tab") {
      if (commands.length > 0) editor.set(`/${commands[popupIndex]!.name} `);
      else if (controller.driver.working && editor.value().trim() !== "") submitLine("queue");
    } else if (action === "escape") {
      if (controller.driver.working) controller.cancel();
      else if (commands.length > 0) popupDismissedFor = editor.value();
      else if (editor.value() === "") {
        // Esc twice on an empty prompt goes back to before the last message, as in Codex
        if (Date.now() - lastEscape < 800) {
          lastEscape = 0;
          void controller.submit("/undo");
        } else {
          lastEscape = Date.now();
          showHint("Press Esc again to edit your previous message.");
        }
      }
    } else if (action === "interrupt") {
      if (controller.driver.working) controller.cancel();
      else if (editor.value() !== "") editor.clear();
      else if (Date.now() - lastCtrlC < EXIT_CONFIRM_MS) leave();
      else {
        lastCtrlC = Date.now();
        showHint("Press Ctrl-C again to leave.");
      }
    } else if (action === "eof") leave();
  }

  // ----- lifecycle -----

  function restoreTerminal() {
    stdout.write("\u001b[?2004l\u001b[?25h");
    stdin.setRawMode?.(false);
    stdin.pause?.();
  }

  try {
    await controller.start(options.start);
  } catch (error) {
    clearInterval(spinner);
    stdout.write(`${(error as Error).message}\n`);
    return 1;
  }

  transcript.subscribe((change) => (change.type === "commit" ? printBlock(change.block) : schedulePaint()));
  stdin.setEncoding?.("utf8");
  stdin.setRawMode?.(true);
  stdin.resume?.();
  stdout.write("\u001b[?2004h");
  stdin.on("data", (chunk) => {
    if (finished) return;
    idle.touch();
    for (const key of decoder.push(chunk.toString())) onKey(key);
    schedulePaint();
  });
  stdout.on?.("resize", () => {
    live.forget();
    schedulePaint();
  });

  const info = controller.statusInfo();
  const meta = controller.currentMeta();
  live.print(
    renderBanner(
      {
        version: options.version,
        model: info.model,
        provider: info.provider,
        cwd: info.cwd,
        permissions: info.permissions,
        resumed: options.start.resume !== undefined ? (meta?.title ?? meta?.id.slice(0, 8)) : undefined,
      },
      { width: width(), color },
    ),
  );
  if (options.start.resume !== undefined) {
    for (const block of transcript.blocks()) printBlock(block);
  }
  paint();
  if (options.initialPrompt) void controller.submit(options.initialPrompt).catch((error: Error) => transcript.add({ kind: "notice", level: "error", text: error.message }));

  const code = await done;
  finished = true;
  clearInterval(spinner);
  clearTimeout(paintTimer);
  clearTimeout(hintTimer);
  idle.stop();
  if (controller.driver.working) {
    controller.cancel();
    for (let waited = 0; controller.driver.working && waited < 3000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  live.clear();
  restoreTerminal();
  const saved = controller.currentMeta();
  await controller.close();
  if (saved?.title !== undefined) stdout.write(`\nSession saved. Resume it with:\n  sakuracode resume ${saved.id}\n`);
  return code;
}
