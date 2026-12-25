// Many framework sessions in one process, one turn at a time per session.
import { join } from "node:path";
import { createBrowserKeeper } from "../browser.ts";
import { undoLastUserMessage } from "../session-history.ts";
import type { McpServerDefinition, Settings } from "../config.ts";
import type { AgentSession, AgentSessionFactory, RedactionKeeper } from "../agent-session.ts";
import { isThinkingLevel, STANDARD_THINKING_LEVELS } from "../framework.ts";
import type { Content, Event, LlmClient, LogEntry, Plugin, RunResult, UserInput } from "../framework.ts";
import { PERMISSION_NAMES, PERMISSION_PRESETS, persistedPermission, restoredPermission } from "../permissions.ts";
import type { PermissionName } from "../permissions.ts";
import { allProviders, listProviders, providerThinkingLevels } from "../providers.ts";
import { titleFromPrompt } from "../session-store.ts";
import type { SessionStore } from "../session-store.ts";
import { listSessions } from "./session-list.ts";
import type { ClientChannel, ListSessionsParams, ListSessionsResult } from "./types.ts";
import { providerFor } from "./auth.ts";
import { applyChange, buildConfigOptions, thinkingFor } from "./config-options.ts";
import type { Choice, ProviderChoice } from "./config-options.ts";
import type { Logger } from "./log.ts";
import { measureContext } from "../context-estimate.ts";
import { idleCompactionReport, mcpReport, medianReplyHitRate, statusReport } from "../reports.ts";
import { MIN_COMPACT_TOKENS } from "../idle-compaction.ts";
import { saveImages } from "./attachments.ts";
import type { PromptImage } from "./content.ts";
import { readScheduleState, SCHEDULE_ENTRY, scheduleSummary } from "../schedule.ts";
import type { Clock, Persister, Scheduler } from "../schedule.ts";
import { createSessionSchedule } from "./session-schedule.ts";
import type { ScheduleSink } from "./session-schedule.ts";
import { schedulePlugin } from "../schedule-tool.ts";
import { snapshotPlugin } from "./snapshot-plugin.ts";
import type { Snapshots } from "./snapshot-plugin.ts";
import type { ToolSnapshot } from "./tool-mapping.ts";
import { safeErrorText } from "./stop-reasons.ts";
export type { ScheduleSink } from "./session-schedule.ts";
import { AcpError, ErrorCode, RETRY_NOTICE } from "./types.ts";
import type { ConfigOption, ModeState } from "./types.ts";

export interface SessionsDeps {
  settings: Settings;
  store: SessionStore;
  env: Record<string, string | undefined>;
  open: AgentSessionFactory;
  /** Review mode of new sessions. */
  permissions: PermissionName;
  /** Ready-made model clients instead of a provider (tests, and the faux model hooks). */
  clients?: { agent: LlmClient; reviewer?: LlmClient } | undefined;
  requestApproval?: ClientChannel["requestApproval"];
  /** Publish a committed configuration before the operation that changed it finishes. */
  changed?: (sessionId: string, options: ConfigOption[], previousMode: PermissionName) => Promise<void>;
  /** Without it scheduled jobs cannot run. */
  scheduled?: ScheduleSink | undefined;
  clock?: Clock | undefined;
  log: Logger;
}

export interface TurnResult {
  result: RunResult;
  /** True when the client asked for a cancel during this turn. */
  cancelled: boolean;
}

export interface ConfigChange {
  configOptions: ConfigOption[];
  /** True when the agent was rebuilt now. False when nothing changed or the change waits for the running turn to end. */
  applied: boolean;
}

export interface Sessions {
  /** Starts a session. `mcp` are the MCP servers the client listed; they run for the life of the session, next to those of the config file. */
  create(cwd: string, mcp?: Record<string, McpServerDefinition>): Promise<string>;
  /** Opens an earlier session (from the store) on its session file; harmless when it is already open. Throws session-not-found for an unknown id. */
  load(sessionId: string, cwd: string, mcp?: Record<string, McpServerDefinition>): Promise<void>;
  list(params: ListSessionsParams): Promise<ListSessionsResult>;
  /** The conversation of the session, oldest first, for the replay. */
  history(sessionId: string): Promise<readonly LogEntry[]>;
  /** Writes the images of a prompt to files next to the session and returns them as framework content. */
  saveImages(sessionId: string, images: readonly PromptImage[]): Promise<Content[]>;
  has(sessionId: string): boolean;
  /** The review mode the agent runs with now (a change waiting for the end of a turn is not counted). */
  mode(sessionId: string): PermissionName;
  /** The modes in the older form (`session/new` and `session/load` send them next to the config option). */
  modeState(sessionId: string): ModeState;
  /** The selectors for the session, with their current values (a change waiting for the end of a turn already shows). */
  configOptions(sessionId: string): ConfigOption[];
  /**
   * Sets one selector. When no turn is running the framework agent is rebuilt on the same session file at once (the history
   * stays); during a turn the change waits and is applied before that turn releases the session.
   */
  setConfig(sessionId: string, configId: string, value: unknown): Promise<ConfigChange>;
  /** Runs one turn. `onEvent` is awaited for every event, so the client sees updates in order and a slow client slows the run down. Without input and with `compact`, the conversation is summarised. */
  run(
    sessionId: string,
    input: UserInput | undefined,
    onEvent: (event: Event) => Promise<void>,
    options?: { compact?: boolean; scheduled?: boolean; signal?: AbortSignal | undefined },
  ): Promise<TurnResult>;
  /** Complete file versions for a finished write or edit. */
  snapshot(sessionId: string, callId: string): ToolSnapshot | undefined;
  /** Drops the note about a finished call. */
  forget(sessionId: string, callId: string): void;
  /** Goes back to before the last user message (the model forgets it); returns that message's text, or undefined when there is none. Busy while a turn runs. */
  undo(sessionId: string): Promise<string | undefined>;
  /** Copies the conversation into a new session (not opened here) and returns its id; undefined when there is nothing to copy yet. Busy while a turn runs. */
  fork(sessionId: string): Promise<string | undefined>;
  /** The MCP servers and whether they connected, as a table. */
  mcpReport(sessionId: string): string;
  /** The goal as one line, or the hint to set one. */
  goalText(sessionId: string): Promise<string>;
  /** Sets the goal (replacing an earlier one); the next run is checked against it. Busy while a turn runs. */
  setGoal(sessionId: string, objective: string): Promise<void>;
  /** Ends the goal. Busy while a turn runs. */
  clearGoal(sessionId: string): Promise<void>;
  /** The session's directory and the model's context window. */
  info(sessionId: string): { cwd: string; contextWindow: number };
  /** How full the context is now (an estimate right after a compaction). */
  measure(sessionId: string): Promise<{ used: number; size: number }>;
  /** The scheduled jobs of the session (`/loop`, `/in` and the agent's own wake-ups). */
  schedule(sessionId: string): Scheduler;
  /** The `/status` table. */
  status(sessionId: string): Promise<string>;
  /** Harmless when the session is unknown or idle. */
  cancel(sessionId: string): void;
  /** A turn runs or the agent is being rebuilt. */
  busy(sessionId: string): boolean;
  /** Compacts the conversation if it holds at least `minTokens` and nothing runs; returns the sizes, or undefined when it did nothing. */
  compactIdle(sessionId: string, minTokens: number): Promise<{ before: number; after: number } | undefined>;
  /** Cancels running turns and closes every session. */
  closeAll(): Promise<void>;
}

interface Entry {
  session: AgentSession;
  snapshots: Snapshots;
  /** Kept when the agent is rebuilt. */
  redactionKeeper: RedactionKeeper;
  cwd: string;
  /** MCP servers of the client, kept so a rebuilt agent has them too. */
  mcp: Record<string, McpServerDefinition>;
  titled: boolean;
  running: { cancelled: boolean; cancel(): void } | undefined;
  /** The agent is being rebuilt; no turn may start. */
  switching: Promise<void> | undefined;
  /** A turn nobody asked for is running (an idle compaction, a scheduled job); a prompt that arrives waits for it. */
  background: Promise<unknown> | undefined;
  /** What the agent was built with. */
  choice: Choice & { model: string | undefined };
  /** A change asked for during a turn. */
  pending: Choice | undefined;
  /** Kept when the agent is rebuilt. */
  schedule: Scheduler;
  persister: Persister;
}

export function createSessions(deps: SessionsDeps): Sessions {
  let closed = false;
  const browserKeeper = createBrowserKeeper();
  const entries = new Map<string, Entry>();
  const restoring = new Map<string, Promise<void>>();
  /** The session's image folder: prompt pictures and tool previews (see attachments.ts). */
  const imageDirectory = (sessionId: string) => join(deps.store.root, `${sessionId}.images`);
  const find = (sessionId: string): Entry => {
    const entry = entries.get(sessionId);
    if (closed || !entry) throw new AcpError(ErrorCode.sessionNotFound, `Unknown session ${sessionId}`, { sessionId });
    return entry;
  };

  /** The session, when no turn runs and the agent is not being rebuilt (the goal can change only then). */
  function idle(sessionId: string): Entry {
    const entry = find(sessionId);
    if (entry.running || entry.switching) throw new AcpError(ErrorCode.busy, "A prompt is already running in this session. Wait for it to end or cancel it.", { sessionId });
    return entry;
  }

  /** One choice per configured provider, plus the provider in use when it is not configured (the test hook's "scripted"). */
  function providerChoices(entry: Entry): ProviderChoice[] {
    const defined = allProviders(deps.settings);
    const choices: ProviderChoice[] = listProviders(deps.settings, deps.env).map(({ name, definition, keyPresent }) => {
      const model = name === entry.choice.provider ? (entry.choice.model ?? definition.model) : definition.model;
      return { name, model, keyEnv: definition.keyEnv, available: keyPresent || deps.clients !== undefined, thinkingLevels: providerThinkingLevels(definition) };
    });
    if (!(entry.choice.provider in defined))
      choices.unshift({ name: entry.choice.provider, model: entry.session.model, keyEnv: "", available: true, thinkingLevels: entry.session.thinking === undefined ? [] : STANDARD_THINKING_LEVELS });
    return choices;
  }

  /** What the client should see: a change that waits for the end of a turn already counts, and a model without an effort has no thinking level. */
  function viewOf(entry: Entry, choices = providerChoices(entry)): Choice {
    const wanted = entry.pending ?? entry.choice;
    return {
      provider: wanted.provider,
      thinking: thinkingFor(
        choices.find((choice) => choice.name === wanted.provider),
        wanted.thinking,
      ),
      permissions: wanted.permissions,
    };
  }

  /** The review modes the client may pick. */
  const modes = (): readonly PermissionName[] => PERMISSION_NAMES;

  const modeState = (entry: Entry): ModeState => {
    const current = viewOf(entry).permissions;
    return {
      currentModeId: current,
      availableModes: PERMISSION_NAMES.map((name) => ({
        id: name,
        name: name.charAt(0).toUpperCase() + name.slice(1),
        description: PERMISSION_PRESETS[name].summary,
      })),
    };
  };

  const optionsOf = (entry: Entry): ConfigOption[] => {
    const choices = providerChoices(entry);
    return buildConfigOptions(choices, viewOf(entry, choices), modes());
  };

  async function openFor(
    sessionId: string,
    cwd: string,
    choice: Choice & { model: string | undefined },
    mcp: Record<string, McpServerDefinition>,
    schedule: Scheduler,
    snapshots: Snapshots,
    redactionKeeper: RedactionKeeper,
  ): Promise<AgentSession> {
    let notifyRetry: ((message: string) => void) | undefined;
    const retryNotices: Plugin = {
      name: RETRY_NOTICE,
      setup(api) {
        notifyRetry = (message) => api.emit({ message });
      },
    };
    return deps.open({
      browserKeeper,
      redactionKeeper,
      settings: Object.keys(mcp).length === 0 ? deps.settings : { ...deps.settings, mcpServers: { ...deps.settings.mcpServers, ...mcp } },
      provider: choice.provider,
      model: choice.model,
      sessionId,
      sessionFile: deps.store.sessionFile(sessionId),
      cwd,
      permissions: choice.permissions,
      requestApproval: deps.requestApproval && ((call, signal) => deps.requestApproval!(sessionId, call, cwd, signal)),
      redaction: deps.settings.redaction,
      thinking: choice.thinking,
      maxTokens: deps.settings.maxTokens,
      timeLimitSeconds: deps.settings.timeLimitSeconds,
      env: deps.env,
      extraPlugins: [snapshotPlugin(snapshots, imageDirectory(sessionId)), schedulePlugin(schedule), retryNotices],
      onRetry: (message) => {
        const text = safeErrorText(message);
        deps.log.warn(`provider retry: ${text}`, { session: sessionId });
        notifyRetry?.(text);
      },
      onNotice: (message) => deps.log.warn(safeErrorText(message), { session: sessionId }),
      ...(deps.clients ? { clients: deps.clients } : {}),
    });
  }

  /** Closes the agent and opens another on the same session file; if that fails the old setup is restored. */
  async function rebuild(sessionId: string, entry: Entry, next: Choice): Promise<void> {
    const previousMode = entry.choice.permissions;
    const model = next.provider === entry.choice.provider ? entry.choice.model : undefined;
    const wanted = { ...next, model };
    const switchAgent = async () => {
      await entry.session.close();
      try {
        entry.session = await openFor(sessionId, entry.cwd, wanted, entry.mcp, entry.schedule, entry.snapshots, entry.redactionKeeper);
      } catch (error) {
        deps.log.warn(`could not switch: ${safeErrorText(error instanceof Error ? error.message : String(error))}`, { session: sessionId });
        if (!closed) entry.session = await openFor(sessionId, entry.cwd, entry.choice, entry.mcp, entry.schedule, entry.snapshots, entry.redactionKeeper);
        throw new AcpError(ErrorCode.internalError, `Could not switch: ${safeErrorText(error instanceof Error ? error.message : String(error))}`);
      }
      entry.choice = wanted;
      await deps.store.update(sessionId, {
        provider: next.provider,
        model: entry.session.model,
        permissions: persistedPermission(next.permissions),
        manualApproval: next.permissions === "manual",
        ...(next.thinking !== undefined ? { thinking: next.thinking } : {}),
      });
      deps.log.info("session reconfigured", { session: sessionId, provider: next.provider, thinking: next.thinking ?? "none", permissions: next.permissions });
      if (!closed) await deps.changed?.(sessionId, optionsOf(entry), previousMode);
    };
    entry.switching = switchAgent();
    try {
      await entry.switching;
    } finally {
      entry.switching = undefined;
    }
  }

  async function applyPending(sessionId: string, entry: Entry): Promise<void> {
    const next = entry.pending;
    if (closed || !next) return;
    entry.pending = undefined;
    try {
      if (!same(next, viewOf(entry))) await rebuild(sessionId, entry, next);
    } catch (error) {
      deps.log.warn(`pending change not applied: ${safeErrorText(error instanceof Error ? error.message : String(error))}`, { session: sessionId });
      if (!closed) await deps.changed?.(sessionId, optionsOf(entry), entry.choice.permissions).catch(() => undefined);
    }
  }

  /** Opens the agent for a session and registers it. */
  async function begin(
    sessionId: string,
    cwd: string,
    mcp: Record<string, McpServerDefinition>,
    provider: string,
    model: string | undefined,
    titled: boolean,
    saved?: string,
    restore = false,
    permissions = deps.permissions,
  ): Promise<void> {
    if (closed) throw new AcpError(ErrorCode.internalError, "The ACP connection is closing.");
    // Explicit startup settings win; only saved values need adaptation to the current provider.
    const requested = isThinkingLevel(saved) ? saved : undefined;
    const definition = allProviders(deps.settings)[provider];
    const restored = requested !== undefined && definition ? thinkingFor({ thinkingLevels: providerThinkingLevels(definition) }, requested) : requested;
    const wanted = deps.settings.thinking ?? restored;
    const { schedule, persister } = createSessionSchedule({
      sessionId,
      settings: deps.settings.schedule,
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.scheduled ? { sink: deps.scheduled } : {}),
      busy: () => api.busy(sessionId),
      append: async (state) => void (await entries.get(sessionId)?.session.agent.log.append({ type: "custom", customType: SCHEDULE_ENTRY, data: state })),
    });
    const snapshots: Snapshots = new Map();
    const redactionKeeper: RedactionKeeper = {};
    const session = await openFor(sessionId, cwd, { provider, model, thinking: wanted, permissions }, mcp, schedule, snapshots, redactionKeeper);
    try {
      // the jobs belong to the conversation
      if (restore) schedule.load(readScheduleState(await session.agent.log.branch()));
      await deps.store.update(sessionId, {
        provider,
        model: session.model,
        permissions: persistedPermission(permissions),
        manualApproval: permissions === "manual",
        ...(session.thinking !== undefined ? { thinking: session.thinking } : {}),
      });
      if (closed) throw new AcpError(ErrorCode.internalError, "The ACP connection closed while the session was opening.");
      entries.set(sessionId, {
        session,
        snapshots,
        redactionKeeper,
        cwd,
        mcp,
        titled,
        running: undefined,
        switching: undefined,
        background: undefined,
        choice: { provider, model, thinking: session.thinking, permissions },
        pending: undefined,
        schedule,
        persister,
      });
    } catch (error) {
      schedule.close();
      await session.close();
      throw error;
    }
  }

  const same = (a: Choice, b: Choice) => a.provider === b.provider && a.thinking === b.thinking && a.permissions === b.permissions;

  async function runTurn(sessionId: string, input: UserInput | undefined, onEvent: (event: Event) => Promise<void>, options?: { compact?: boolean; scheduled?: boolean }): Promise<TurnResult> {
    const entry = find(sessionId);
    // checked and set before the first await: two prompts cannot both pass
    if (entry.running || entry.switching) throw new AcpError(ErrorCode.busy, "A prompt is already running in this session. Wait for it to end or cancel it.", { sessionId });
    const handle = entry.session.agent.run(input, options?.compact ? { compact: true } : undefined);
    const running = {
      cancelled: false,
      cancel() {
        running.cancelled = true;
        handle.cancel();
      },
    };
    entry.running = running;
    try {
      if (!entry.titled) {
        entry.titled = true;
        const text = typeof input === "string" ? input : (input ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
        if (text.trim() !== "") await deps.store.update(sessionId, { title: titleFromPrompt(text) });
      }
      for await (const event of handle.events) await onEvent(event);
      return { result: await handle.result, cancelled: running.cancelled };
    } catch (error) {
      handle.cancel();
      // The kernel still owns the session log until its cancellation has settled.
      await handle.result.catch(() => undefined);
      throw error;
    } finally {
      entry.running = undefined;
      await applyPending(sessionId, entry);
      // jobs changed during the turn are written now; one that came due meanwhile may fire shortly after
      entry.persister.flush();
      entry.schedule.poke();
      await deps.store.update(sessionId, {}).catch(() => undefined);
    }
  }

  const api: Sessions = {
    list: (params) => listSessions(deps.store, params),
    async create(cwd, mcp = {}) {
      // with ready-made clients (tests, the faux hooks) no key is needed; a configured provider name still shows in the selectors
      const provider = deps.clients
        ? deps.settings.provider !== undefined && deps.settings.provider in allProviders(deps.settings)
          ? deps.settings.provider
          : "scripted"
        : providerFor(deps.settings, deps.env);
      const meta = await deps.store.create({ cwd, provider, model: deps.settings.model ?? "" });
      await begin(meta.id, cwd, mcp, provider, deps.settings.model, false);
      deps.log.info("session created", { session: meta.id, provider, permissions: deps.permissions, mcpServers: Object.keys(mcp).length });
      return meta.id;
    },
    async load(sessionId, cwd, mcp = {}) {
      const meta = /^[\w-]+$/.test(sessionId) ? await deps.store.get(sessionId) : undefined;
      if (!meta) throw new AcpError(ErrorCode.sessionNotFound, `Unknown session ${sessionId}`, { sessionId });
      if (meta.cwd !== cwd) throw new AcpError(ErrorCode.invalidParams, "cwd does not match the stored session directory");
      if (entries.has(sessionId)) return;
      // the provider the conversation used, if it can be used now; else the one a new session would get
      const known = allProviders(deps.settings);
      const usable = deps.clients !== undefined || (meta.provider in known && listProviders(deps.settings, deps.env).some((entry) => entry.name === meta.provider && entry.keyPresent));
      const provider = usable ? meta.provider : deps.clients ? "scripted" : providerFor(deps.settings, deps.env);
      const pending = restoring.get(sessionId);
      if (pending) return pending;
      const restore = begin(
        sessionId,
        cwd,
        mcp,
        provider,
        usable && meta.model !== "" ? meta.model : deps.settings.model,
        meta.title !== undefined,
        meta.thinking,
        true,
        restoredPermission(meta, deps.permissions),
      );
      restoring.set(sessionId, restore);
      try {
        await restore;
        deps.log.info("session loaded", { session: sessionId, provider, mcpServers: Object.keys(mcp).length });
      } finally {
        restoring.delete(sessionId);
      }
    },
    async history(sessionId) {
      return find(sessionId).session.agent.log.branch();
    },
    async saveImages(sessionId, images) {
      find(sessionId);
      return saveImages(imageDirectory(sessionId), images);
    },
    has: (sessionId) => entries.has(sessionId),
    busy: (sessionId) => {
      const entry = entries.get(sessionId);
      return entry === undefined || entry.running !== undefined || entry.switching !== undefined;
    },
    async compactIdle(sessionId, minTokens) {
      const entry = entries.get(sessionId);
      if (!entry || entry.running || entry.switching) return undefined;
      const active = entry.session;
      const before = (await measureContext(active.agent)).tokens;
      if (closed || entry.session !== active || entry.running || entry.switching) return undefined;
      if (before < Math.max(MIN_COMPACT_TOKENS, minTokens)) return undefined;
      let compacted = false;
      const turn = runTurn(
        sessionId,
        undefined,
        async (event) => {
          if (event.type === "compaction") compacted = true;
        },
        { compact: true },
      );
      entry.background = turn;
      try {
        const result = await turn;
        if (result.result.reason !== "done" || !compacted) return undefined;
      } finally {
        entry.background = undefined;
      }
      return { before, after: (await measureContext(entry.session.agent)).tokens };
    },
    configOptions: (sessionId) => optionsOf(find(sessionId)),
    modeState: (sessionId) => modeState(find(sessionId)),
    mode: (sessionId) => find(sessionId).choice.permissions,
    async setConfig(sessionId, configId, value) {
      const entry = find(sessionId);
      if (entry.switching) {
        await entry.switching.catch(() => undefined);
        return api.setConfig(sessionId, configId, value);
      }
      const choices = providerChoices(entry);
      const view = viewOf(entry, choices);
      const next = applyChange(choices, view, configId, value, modes());
      if (same(next, view)) return { configOptions: optionsOf(entry), applied: false };
      if (entry.running) {
        entry.pending = same(next, viewOf({ ...entry, pending: undefined }, choices)) ? undefined : next;
        return { configOptions: optionsOf(entry), applied: false };
      }
      await rebuild(sessionId, entry, next);
      return { configOptions: optionsOf(entry), applied: true };
    },
    snapshot: (sessionId, callId) => find(sessionId).snapshots.get(callId),
    forget: (sessionId, callId) => void find(sessionId).snapshots.delete(callId),
    async undo(sessionId) {
      const { agent } = idle(sessionId).session;
      return undoLastUserMessage(agent);
    },
    async fork(sessionId) {
      const entry = idle(sessionId);
      const meta = await deps.store.get(sessionId);
      if (!meta || meta.title === undefined) return undefined;
      const child = await deps.store.create({ cwd: entry.cwd, provider: meta.provider, model: meta.model, parentId: sessionId });
      await entry.session.agent.fork(deps.store.sessionFile(child.id));
      await deps.store.update(child.id, {
        title: `fork: ${meta.title}`,
        permissions: persistedPermission(entry.choice.permissions),
        manualApproval: entry.choice.permissions === "manual",
        ...(meta.thinking !== undefined ? { thinking: meta.thinking } : {}),
      });
      return child.id;
    },
    mcpReport: (sessionId) => mcpReport(find(sessionId).session.agent.mcp),
    async goalText(sessionId) {
      const goal = await find(sessionId).session.agent.goal();
      return goal ? `Goal (${goal.status}): ${goal.objective}` : "No goal is set. Use `/goal <objective>`.";
    },
    async setGoal(sessionId, objective) {
      const entry = idle(sessionId);
      await entry.session.agent.setGoal({ objective });
    },
    async clearGoal(sessionId) {
      await idle(sessionId).session.agent.clearGoal();
    },
    info(sessionId) {
      const entry = find(sessionId);
      return { cwd: entry.cwd, contextWindow: entry.session.contextWindow };
    },
    async measure(sessionId) {
      const entry = find(sessionId);
      const measured = await measureContext(entry.session.agent);
      return { used: measured.tokens, size: measured.window };
    },
    schedule: (sessionId) => find(sessionId).schedule,
    async status(sessionId) {
      const entry = find(sessionId);
      const { agent } = entry.session;
      const measured = await measureContext(agent);
      const context = await agent.context();
      return statusReport({
        sessionId,
        sessionFile: deps.store.sessionFile(sessionId),
        cwd: entry.cwd,
        provider: entry.session.provider,
        model: entry.session.model,
        thinking: entry.session.thinking,
        permissions: entry.session.permissions,
        redaction: entry.session.redaction,
        browser: entry.session.browser,
        context: { ...context, tokens: measured.tokens, free: Math.max(0, measured.window - measured.tokens) },
        contextEstimated: measured.estimated,
        usage: await agent.usage(),
        medianHitRate: medianReplyHitRate(await agent.log.branch()),
        goal: await agent.goal(),
        working: entry.running !== undefined,
        scheduled: scheduleSummary(entry.schedule),
        idleCompaction: idleCompactionReport(deps.settings),
        timeLimitSeconds: deps.settings.timeLimitSeconds,
        maxTokens: deps.settings.maxTokens,
      });
    },
    run: async (sessionId, input, onEvent, options) => {
      // a turn nobody asked for (idle compaction, a scheduled job) finishes first, then the prompt runs; cancelling still works on the running turn
      const entry = find(sessionId);
      const signal = options?.signal;
      if (entry.background && !signal?.aborted) {
        let cancelWait!: () => void;
        const cancelled = new Promise<void>((resolve) => (cancelWait = resolve));
        signal?.addEventListener("abort", cancelWait, { once: true });
        try {
          await Promise.race([entry.background.catch(() => undefined), cancelled]);
        } finally {
          signal?.removeEventListener("abort", cancelWait);
        }
      }
      if (signal?.aborted) return { result: { reason: "cancelled" }, cancelled: true };
      const turn = runTurn(sessionId, input, onEvent, options);
      if (!options?.scheduled) return turn;
      entry.background = turn;
      try {
        return await turn;
      } finally {
        if (entry.background === turn) entry.background = undefined;
      }
    },
    cancel(sessionId) {
      entries.get(sessionId)?.running?.cancel();
    },
    async closeAll() {
      closed = true;
      for (const entry of entries.values()) {
        entry.schedule.close();
        entry.running?.cancel();
      }
      const all = [...entries.values()];
      entries.clear();
      await Promise.allSettled(
        all.map(async (entry) => {
          await entry.switching?.catch(() => undefined);
          await entry.session.close();
        }),
      );
      for (const entry of all) entry.snapshots.clear();
      await browserKeeper.close(); // the browser belongs to this process: a session that is reopened or closed does not close it
    },
  };
  return api;
}
