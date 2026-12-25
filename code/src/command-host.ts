// What the slash commands do, for the controller: reports, switching the model or the permissions, new, resumed and forked sessions, undo, diff, goals and
// the schedule. It owns no state of its own; the controller gives it what it needs through `HostContext`.
import type { AgentSession } from "./agent-session.ts";
import { undoLastUserMessage } from "./session-history.ts";
import type { ControllerDeps, Option } from "./session-controller.ts";
import { isPermissionName, PERMISSION_NAMES, PERMISSION_PRESETS } from "./permissions.ts";
import type { PermissionName } from "./permissions.ts";
import { allProviders, listProviders, providerThinkingLevels } from "./providers.ts";
import { resolveThinkingLevel } from "./thinking.ts";
import { idleCompactionReport, mcpReport, mcpServerReport, mcpState, medianReplyHitRate, modelsReport, permissionsReport, statusReport } from "./reports.ts";
import type { RunDriver } from "./run-driver.ts";
import type { SessionMeta } from "./session-store.ts";
import type { ShellRunner } from "./shell.ts";
import { helpMarkdown } from "./slash-commands.ts";
import type { CommandHost } from "./slash-commands.ts";
import { scheduleCommand, scheduleSummary } from "./schedule.ts";
import { runningTasks, tasksCommand } from "./background-tasks.ts";
import type { createScheduler } from "./schedule.ts";
import type { ContextStatus, RunResult, ThinkingLevel, UserInput } from "./framework.ts";
import { isThinkingLevel } from "./framework.ts";

/** The provider, model, permissions, redaction and thinking level the current session was opened with. */
export interface Choice {
  provider: string;
  model: string | undefined;
  permissions: PermissionName;
  redaction: boolean;
  thinking: ThinkingLevel | undefined;
}

/** What the commands need from the controller. */
export interface HostContext {
  deps: ControllerDeps;
  shell: ShellRunner;
  driver: RunDriver;
  scheduler: ReturnType<typeof createScheduler>;
  notice(level: "info" | "warn" | "error", text: string): void;
  requireSession(): AgentSession;
  meta(): SessionMeta | undefined;
  /** Where the background tasks of this conversation are. */
  tasksDir(): string;
  setMeta(meta: SessionMeta): void;
  choice(): Choice;
  clearPendingPermissions(): void;
  /** Waits for a run that is starting or ending; false = the agent is working. */
  whenIdle(): Promise<boolean>;
  reopen(patch: Partial<Choice>): Promise<boolean>;
  closeCurrent(options: { discardIfEmpty: boolean }): Promise<void>;
  /** `copyOf`: the conversation this one was copied from; what was hidden there stays hidden here. */
  open(target: SessionMeta, choice: Choice, copyOf?: string): Promise<void>;
  startFresh(): Promise<void>;
  switchTo(target: SessionMeta): Promise<void>;
  refreshContext(): Promise<void>;
  runInput(input: UserInput | undefined, options?: { compact?: boolean }): Promise<RunResult>;
  startPrompt(text: string): Promise<RunResult>;
  statusContext(active: AgentSession): Promise<{ context: ContextStatus; contextEstimated: boolean }>;
}

// tracked changes against HEAD (or the index in a repository without commits), then every untracked file as an addition
const DIFF_COMMAND =
  'git --no-pager diff HEAD 2>/dev/null || git --no-pager diff; git ls-files --others --exclude-standard | while read -r f; do git --no-pager diff --no-index -- /dev/null "$f"; done';

export function createCommandHost(ctx: HostContext): CommandHost {
  const { deps } = ctx;
  const { store, transcript, surface } = deps;
  const { shell, driver, scheduler, notice, requireSession, reopen, closeCurrent, open, startFresh, switchTo, refreshContext, runInput, startPrompt, statusContext } = ctx;
  /** The name of the row the user takes. Undefined: left with Esc, or it was the current one already. */
  async function chooseOther(title: string, options: readonly Option[], current: string | undefined): Promise<string | undefined> {
    const at = options.findIndex((option) => option.name === current);
    const index = await surface.choose!(title, options, Math.max(0, at));
    return index === undefined || index === at ? undefined : options[index]?.name;
  }
  const host: CommandHost = {
    print: (markdown) => transcript.add({ kind: "info", markdown }),
    fail: (text) => notice("error", text),
    help: helpMarkdown,
    async status() {
      const active = requireSession();
      return statusReport({
        sessionId: ctx.meta()?.id ?? "?",
        sessionFile: store.sessionFile(ctx.meta()?.id ?? "?"),
        cwd: deps.cwd,
        provider: active.provider,
        model: active.model,
        thinking: active.thinking,
        permissions: active.permissions,
        redaction: active.redaction,
        browser: active.browser,
        ...(await statusContext(active)),
        usage: await active.agent.usage(),
        medianHitRate: medianReplyHitRate(await active.agent.log.branch()),
        goal: await active.agent.goal(),
        working: driver.working,
        scheduled: scheduleSummary(scheduler),
        background: runningTasks(ctx.tasksDir()).length,
        idleCompaction: idleCompactionReport(deps.settings),
        timeLimitSeconds: deps.settings.timeLimitSeconds,
        maxTokens: deps.settings.maxTokens,
      });
    },
    async models() {
      const listings = listProviders(deps.settings, deps.env);
      const { provider, model = "" } = ctx.choice();
      if (!surface.choose) return host.print(modelsReport(listings, { provider, model }));
      const rows = listings.map((entry) => ({
        name: entry.name,
        note: `${entry.name === provider ? model : entry.definition.model}${entry.keyPresent ? "" : `  (needs ${entry.definition.keyEnv})`}`,
      }));
      const wanted = await chooseOther("Model", rows, provider);
      if (wanted === undefined) return;
      const entry = listings.find((item) => item.name === wanted)!;
      if (!entry.keyPresent) return notice("error", `${entry.definition.keyEnv} is not set, so ${entry.name} cannot answer. Set it in the environment and start sakuracode again.`);
      await host.switchModel(entry.name, undefined);
    },
    async switchModel(provider, model) {
      if (provider === undefined) return;
      if (!(provider in allProviders(deps.settings))) return notice("error", `Unknown provider "${provider}". Known: ${Object.keys(allProviders(deps.settings)).join(", ")}.`);
      const thinking = resolveThinkingLevel(providerThinkingLevels(allProviders(deps.settings)[provider]), ctx.choice().thinking);
      if (await reopen({ provider, model, thinking }))
        notice("info", `Now using ${ctx.choice().model} via ${ctx.choice().provider}. Thinking: ${requireSession().thinking ?? "not supported"}. The conversation continues.`);
    },
    async thinking(level) {
      const active = requireSession();
      const levels = providerThinkingLevels(allProviders(deps.settings)[active.provider]);
      if (levels.length === 0) return notice("error", "This provider's preset has no configurable thinking level.");
      if (level === undefined) {
        if (!surface.choose) return host.print(`Thinking: **${active.thinking ?? "default"}**. Supported: ${levels.join(", ")}.`);
        level = await chooseOther(
          "Thinking",
          levels.map((name) => ({ name })),
          active.thinking,
        );
        if (level === undefined) return;
      }
      if (!isThinkingLevel(level) || !levels.includes(level)) return notice("error", `Unsupported thinking level "${level}". Supported: ${levels.join(", ")}.`);
      if (level === active.thinking) return;
      if (await reopen({ thinking: level })) notice("info", `Thinking: ${level}. The conversation continues.`);
    },
    async permissions(name) {
      if (name === undefined) {
        const { permissions, redaction } = ctx.choice();
        if (!surface.choose) return host.print(permissionsReport(permissions, redaction));
        name = await chooseOther(
          "Permissions",
          PERMISSION_NAMES.map((preset) => ({ name: preset, note: PERMISSION_PRESETS[preset].summary })),
          permissions,
        );
        if (name === undefined) return;
      }
      if (!isPermissionName(name)) return notice("error", `Unknown preset "${name}". Use auto, read-only, strict, manual or full-access.`);
      ctx.clearPendingPermissions();
      if (await reopen({ permissions: name })) notice("info", `Permissions: ${name}.`);
    },
    async redaction(value) {
      if (value === undefined) {
        const now = ctx.choice().redaction ? "on" : "off";
        if (!surface.choose) return host.print(`Redaction is **${now}**. Use \`/redaction on\` or \`/redaction off\`.`);
        const rows = [
          { name: "on", note: "secrets are hidden from the model provider" },
          { name: "off", note: "new secrets go out as they are; those hidden before stay hidden" },
        ];
        value = (await chooseOther("Redaction", rows, now)) as "on" | "off" | undefined;
        if (value === undefined) return;
      }
      if (await reopen({ redaction: value === "on" })) notice("info", `Redaction is ${value}.`);
    },
    async compact() {
      let compacted = false;
      const stop = driver.onEvent((event) => {
        if (event.type === "compaction") compacted = true;
      });
      const result = await runInput(undefined, { compact: true });
      stop();
      if (result.reason === "done" && !compacted) notice("info", "Nothing worth summarising yet.");
    },
    async newSession() {
      await closeCurrent({ discardIfEmpty: true });
      transcript.reset();
      await startFresh();
      notice("info", `New session ${ctx.meta()?.id.slice(0, 8)}.`);
    },
    async clearScreen() {
      surface.clearScreen();
      await host.newSession();
    },
    async resume(reference) {
      let target: SessionMeta | undefined;
      if (reference === undefined) {
        const all = (await store.list()).filter((item) => item.title !== undefined && item.id !== ctx.meta()?.id);
        if (all.length === 0) return notice("info", "There are no earlier sessions to resume.");
        target = await surface.pickSession(all);
        if (!target) return;
      } else {
        target = await store.find(reference, reference === "last" ? { cwd: deps.cwd } : {});
        if (!target && reference === "last") target = (await store.list()).find((item) => item.title !== undefined && item.id !== ctx.meta()?.id);
        if (!target) return notice("error", `No session matches "${reference}".`);
      }
      await switchTo(target);
    },
    async fork() {
      const active = requireSession();
      const meta = ctx.meta();
      if (!meta || meta.title === undefined) return notice("info", "There is nothing to fork yet.");
      const child = await store.create({ cwd: deps.cwd, provider: ctx.choice().provider, model: ctx.choice().model ?? "", parentId: meta.id });
      await active.agent.fork(store.sessionFile(child.id));
      await store.update(child.id, { title: `fork: ${meta.title}` });
      const forked = (await store.get(child.id))!;
      await closeCurrent({ discardIfEmpty: false });
      await open(forked, ctx.choice(), meta.id);
      notice("info", `Forked into session ${forked.id.slice(0, 8)}. The original session is unchanged.`);
    },
    async undo() {
      const active = requireSession();
      const text = await undoLastUserMessage(active.agent);
      if (text === undefined) return notice("info", "There is no message to undo.");
      notice("info", "Went back to before your last message. It is in the prompt; edit it and send it again.");
      surface.prefill(text);
      await refreshContext();
    },
    async rename(title) {
      const meta = ctx.meta();
      if (!meta) return;
      ctx.setMeta(await store.update(meta.id, { title }));
      notice("info", `Session renamed to "${title}".`);
    },
    runPrompt(prompt) {
      void startPrompt(prompt).catch((error: Error) => notice("error", error.message));
    },
    async diff() {
      const result = await shell(DIFF_COMMAND, deps.cwd);
      const body = result.output.trim();
      host.print(body === "" ? "No uncommitted changes." : ["````diff", body.length > 20_000 ? `${body.slice(0, 20_000)}\n… (cut)` : body, "````"].join("\n"));
    },
    async goal(argument) {
      const active = requireSession();
      if (argument === undefined) {
        const goal = await active.agent.goal();
        return host.print(goal ? `Goal (${goal.status}): ${goal.objective}` : "No goal is set. Use `/goal <objective>`.");
      }
      if (argument === "clear") {
        await active.agent.clearGoal();
        return notice("info", "Goal cleared.");
      }
      await active.agent.setGoal({ objective: argument });
      notice("info", "Goal set. Working on it now; it is checked before the agent may stop.");
      await startPrompt(argument);
    },
    async mcp() {
      const status = requireSession().agent.mcp;
      const names = Object.keys(status);
      if (!surface.choose || names.length === 0) return host.print(mcpReport(status));
      const rows = [...names.map((name) => ({ name, note: mcpState(status[name]!) })), { name: "Reconnect all", note: "start the servers again" }];
      const index = await surface.choose("MCP servers", rows, 0);
      if (index === undefined) return;
      const name = names[index];
      if (name !== undefined) return host.print(mcpServerReport(name, status[name]!, deps.settings.mcpServers[name]));
      // the list was open while a run may have begun
      if (!(await ctx.whenIdle())) return notice("warn", "The servers cannot be started again while the agent is working. Press Esc to cancel the run first.");
      if (!(await reopen({}))) return;
      const now = Object.values(requireSession().agent.mcp);
      notice("info", `${now.filter((server) => server.ok).length} of ${now.length} MCP servers connected.`);
    },
    tasks: (args) => tasksCommand(args, ctx.tasksDir(), deps.makeEnvironment !== undefined),
    schedule(name, args) {
      const reply = scheduleCommand(scheduler, name, args);
      if (reply.error) notice("error", reply.text);
      else host.print(reply.text);
    },
    exit: () => surface.exit(),
  };
  return host;
}
