// The ACP agent: routes the protocol methods to the session registry and the pure mappers. It knows nothing of JSON-RPC framing
// (that is `connection.ts`) and nothing of the model.
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { initializeResult } from "./capabilities.ts";
import type { AgentIdentity } from "./capabilities.ts";
import { AVAILABLE_COMMANDS, parseCommand } from "./commands.ts";
import { promptContent } from "./content.ts";
import type { PromptImage } from "./content.ts";
import type { Content } from "../framework.ts";
import { imageMediaType } from "../images.ts";
import { expandMentions } from "../mentions.ts";
import { describeCheck, goalChecks } from "./goal-notes.ts";
import { outcomeOfRun, promptFor, scheduleCommand } from "../schedule.ts";
import type { FireOutcome, Job } from "../schedule.ts";
import { clientMcpServers } from "./mcp.ts";
import { imageFilesOf, replayUpdates } from "./replay.ts";
import { loadImageFiles } from "./attachments.ts";
import { createUpdateMapper } from "./events-to-updates.ts";
import type { Logger } from "./log.ts";
import type { Sessions, TurnResult } from "./sessions.ts";
import { outcomeOf, safeErrorText } from "./stop-reasons.ts";
import { AcpError, ErrorCode } from "./types.ts";
import type {
  ClientChannel,
  InitializeParams,
  InitializeResult,
  ListSessionsParams,
  ListSessionsResult,
  NewSessionParams,
  NewSessionResult,
  LoadSessionParams,
  LoadSessionResult,
  PromptParams,
  PromptResult,
  SetConfigParams,
  SetConfigResult,
  SetModeParams,
} from "./types.ts";

export interface AgentHandlers {
  initialize(params: InitializeParams): Promise<InitializeResult>;
  authenticate(params: unknown): Promise<Record<string, never>>;
  newSession(params: NewSessionParams, channel: ClientChannel): Promise<NewSessionResult>;
  loadSession(params: LoadSessionParams, channel: ClientChannel): Promise<LoadSessionResult>;
  listSessions(params: ListSessionsParams): Promise<ListSessionsResult>;
  resumeSession(params: LoadSessionParams, channel: ClientChannel): Promise<LoadSessionResult>;
  setConfigOption(params: SetConfigParams, channel: ClientChannel): Promise<SetConfigResult>;
  /** The older form of the review-mode selector. */
  setMode(params: SetModeParams, channel: ClientChannel): Promise<Record<string, never>>;
  /** `signal` aborts when the client cancels this request with `$/cancel_request`; that ends the turn like `session/cancel`. */
  prompt(params: PromptParams, channel: ClientChannel, signal?: AbortSignal): Promise<PromptResult>;
  cancel(params: { sessionId: string }): Promise<void>;
  /**
   * Runs a scheduled job as a turn and streams it with `session/update` notifications outside any prompt request (experimental: a client may
   * not show them; the turn is in the session file either way). Never throws.
   */
  fireScheduled(sessionId: string, job: Job, channel: ClientChannel): Promise<FireOutcome>;
}

export interface AcpAgentDeps {
  sessions: Sessions;
  identity: AgentIdentity;
  log: Logger;
  /** The home directory, for `@~/path`. */
  home?: string | undefined;
  /** Told when a session is opened and when a turn ends, so it can compact an idle one. */
  idle?: { touch(sessionId: string): void };
}

export function createAcpAgent(deps: AcpAgentDeps): AgentHandlers {
  const { sessions, log } = deps;
  // A foreground prompt owns cancellation while preparing attachments and waiting for a background turn too.
  const prompts = new Map<string, AbortController>();

  // every handler is wrapped once: a failure becomes an error answer with a code, never a crash, and never reaches another session
  const guard = <A extends unknown[], R>(method: string, handler: (...args: A) => Promise<R>) => {
    return async (...args: A): Promise<R> => {
      try {
        return await handler(...args);
      } catch (error) {
        if (error instanceof AcpError) throw error;
        log.error(`${method} failed: ${safeErrorText(error instanceof Error ? error.message : String(error))}`);
        throw new AcpError(ErrorCode.internalError, "The agent hit an internal error. See its log on stderr.");
      }
    };
  };

  /** The client learns the session id from the answer, so the menu of commands follows it. */
  const announcements = new Map<string, { channel: ClientChannel; timer: NodeJS.Timeout | undefined; sending: Promise<void> | undefined }>();
  const flushCommands = (sessionId: string): Promise<void> => {
    const pending = announcements.get(sessionId);
    if (!pending) return Promise.resolve();
    clearTimeout(pending.timer);
    pending.sending ??= Promise.resolve()
      .then(() => pending.channel.update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [...AVAILABLE_COMMANDS] }))
      .finally(() => {
        if (announcements.get(sessionId) === pending) announcements.delete(sessionId);
      });
    return pending.sending;
  };
  const announceCommands = (sessionId: string, channel: ClientChannel) => {
    if (announcements.has(sessionId)) return;
    const pending = { channel, timer: undefined as NodeJS.Timeout | undefined, sending: undefined as Promise<void> | undefined };
    announcements.set(sessionId, pending);
    pending.timer = setTimeout(() => void flushCommands(sessionId).catch(() => undefined), 0);
  };

  const restoreSession = async (params: LoadSessionParams, channel: ClientChannel, replay: boolean): Promise<LoadSessionResult> => {
    const { sessionId, cwd } = params;
    if (!isAbsolute(cwd)) throw new AcpError(ErrorCode.invalidParams, "cwd must be an absolute path");
    const mcp = clientMcpServers(params.mcpServers ?? []);
    if (mcp.skipped > 0) log.warn("restoring session: MCP servers that are not a command to run were left out", { count: mcp.skipped });
    await sessions.load(sessionId, cwd, mcp.servers);
    if (replay) {
      const history = await sessions.history(sessionId);
      const images = await loadImageFiles(imageFilesOf(history));
      for (const update of replayUpdates(history, { cwd, images })) await channel.update(sessionId, update);
    }
    await channel.update(sessionId, { sessionUpdate: "usage_update", ...(await sessions.measure(sessionId)) });
    announceCommands(sessionId, channel);
    deps.idle?.touch(sessionId);
    return { configOptions: sessions.configOptions(sessionId), modes: sessions.modeState(sessionId) };
  };

  /** Runs one turn of a session and streams its updates to the client. Used by a prompt and by a scheduled job. */
  const streamTurn = async (
    id: string,
    channel: ClientChannel,
    request: {
      text: string;
      images: PromptImage[];
      compact: boolean;
      scheduled?: boolean;
      signal?: AbortSignal | undefined /** Told once, when the turn has started. */;
      started?: () => Promise<void>;
    },
  ): Promise<TurnResult> => {
    if (!request.scheduled && prompts.has(id)) throw new AcpError(ErrorCode.busy, "A prompt is already running in this session. Wait for it to end or cancel it.", { sessionId: id });
    const controller = new AbortController();
    if (!request.scheduled) prompts.set(id, controller);
    const cancel = () => {
      controller.abort();
      sessions.cancel(id);
    };
    request.signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (request.signal?.aborted) cancel();
      if (controller.signal.aborted) return { result: { reason: "cancelled" }, cancelled: true };
      const say = (message: string) => channel.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message }, messageId: randomUUID() });
      const { cwd, contextWindow } = sessions.info(id);
      // `@path` (typed, or a file link the client sent) is expanded as in the terminal: the paths are named to the agent, and pictures are attached
      const mentions = await expandMentions(request.text, cwd, deps.home);
      const attached: Content[] = [
        ...(await sessions.saveImages(id, request.images)),
        ...mentions.images.map((path): Content => ({ type: "image", mediaType: imageMediaType(path) ?? "image/png", ref: path })),
      ];
      const input = attached.length === 0 ? mentions.text : [{ type: "text" as const, text: mentions.text === "" ? "(see the attached image)" : mentions.text }, ...attached];
      let checksSeen = goalChecks(await sessions.history(id)).length;
      const mapper = createUpdateMapper({ cwd, contextWindow, snapshot: (callId) => sessions.snapshot(id, callId) });
      let opened = false;
      const turn = await sessions.run(
        id,
        request.compact ? undefined : input,
        async (event) => {
          if (!opened) {
            opened = true;
            await request.started?.();
          }
          // the goal check leaves its findings in the log between turns; the person sees what is left
          if (event.type === "turn_start") {
            const checks = goalChecks(await sessions.history(id));
            for (const check of checks.slice(checksSeen)) {
              const note = describeCheck(check);
              if (note) await say(note);
            }
            checksSeen = checks.length;
          }
          for (const update of mapper.push(event)) await channel.update(id, update);
          if (event.type === "tool_end") sessions.forget(id, event.call.id);
          if (event.type === "compaction") {
            await channel.update(id, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `Context compacted (it held ${event.tokensBefore.toLocaleString("en-US")} tokens).\n\n` },
              messageId: randomUUID(),
            });
            await channel.update(id, { sessionUpdate: "usage_update", ...(await sessions.measure(id)) });
          }
        },
        { ...(request.compact ? { compact: true } : {}), ...(request.scheduled ? { scheduled: true } : {}), signal: controller.signal },
      );
      return turn;
    } finally {
      request.signal?.removeEventListener("abort", cancel);
      if (prompts.get(id) === controller) prompts.delete(id);
      deps.idle?.touch(id);
    }
  };

  return {
    initialize: guard("initialize", async (params) => {
      return initializeResult(params, deps.identity);
    }),
    // no authentication is needed yet (keys come from the environment), so there is nothing to do and nothing can fail
    authenticate: guard("authenticate", async () => ({})),
    newSession: guard("session/new", async (params, channel) => {
      if (typeof params.cwd !== "string" || !isAbsolute(params.cwd))
        throw new AcpError(ErrorCode.invalidParams, "cwd must be an absolute path", { cwd: typeof params.cwd === "string" ? params.cwd : undefined });
      const mcp = clientMcpServers(params.mcpServers);
      if (mcp.skipped > 0) log.warn("session/new: MCP servers that are not a command to run were left out", { count: mcp.skipped });
      const sessionId = await sessions.create(params.cwd, mcp.servers);
      announceCommands(sessionId, channel);
      deps.idle?.touch(sessionId);
      return { sessionId, configOptions: sessions.configOptions(sessionId), modes: sessions.modeState(sessionId) };
    }),
    loadSession: guard("session/load", (params, channel) => restoreSession(params, channel, true)),
    listSessions: guard("session/list", (params) => sessions.list(params)),
    resumeSession: guard("session/resume", (params, channel) => restoreSession(params, channel, false)),
    setConfigOption: guard("session/set_config_option", async (params) => {
      const change = await sessions.setConfig(params.sessionId, params.configId, params.value);
      return { configOptions: change.configOptions };
    }),
    setMode: guard("session/set_mode", async (params) => {
      await sessions.setConfig(params.sessionId, "mode", params.modeId);
      return {};
    }),
    prompt: guard("session/prompt", async (params, channel, signal) => {
      const { text, images } = promptContent(params.prompt);
      if (!sessions.has(params.sessionId)) throw new AcpError(ErrorCode.sessionNotFound, `Unknown session ${params.sessionId}`, { sessionId: params.sessionId });
      if (text === "" && images.length === 0) return { stopReason: "end_turn" };
      const id = params.sessionId;
      await flushCommands(id);
      const command = parseCommand(text);
      const say = (message: string) => channel.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message }, messageId: randomUUID() });
      if (command?.name === "status") {
        await say(await sessions.status(id));
        return { stopReason: "end_turn" };
      }
      if (command?.name === "mcp") {
        await say(sessions.mcpReport(id));
        return { stopReason: "end_turn" };
      }
      if (command?.name === "undo") {
        const undone = await sessions.undo(id);
        await say(undone === undefined ? "There is no message to undo." : `Went back to before your last message. Send it again, changed if you like:\n\n${undone}`);
        await channel.update(id, { sessionUpdate: "usage_update", ...(await sessions.measure(id)) });
        return { stopReason: "end_turn" };
      }
      if (command?.name === "fork") {
        const child = await sessions.fork(id);
        await say(
          child === undefined
            ? "There is nothing to fork yet."
            : `Forked into session ${child}. The conversation here is unchanged. A chat command cannot switch you to another session: open the copy with session/load (where your client offers it), or in the terminal with \`sakuracode resume ${child.slice(0, 8)}\`.`,
        );
        return { stopReason: "end_turn" };
      }
      if (command?.name === "schedule") {
        await say(scheduleCommand(sessions.schedule(id), command.command, command.args).text);
        return { stopReason: "end_turn" };
      }
      if (command?.name === "goal" && command.action === "show") {
        await say(await sessions.goalText(id));
        return { stopReason: "end_turn" };
      }
      if (command?.name === "goal" && command.action === "clear") {
        await sessions.clearGoal(id);
        await say("Goal cleared.");
        return { stopReason: "end_turn" };
      }
      // `/goal <objective>` sets the goal and then works on it, with the objective as the prompt (as in the terminal)
      const goalSet = command?.name === "goal" && command.action === "set" ? command.objective : undefined;
      if (goalSet !== undefined) {
        await sessions.setGoal(id, goalSet);
        await say("Goal set. Working on it now; it is checked before the agent may stop.\n\n");
      }
      const turn = await streamTurn(id, channel, { text: goalSet ?? (command?.name === "prompt" ? command.text : text), images, compact: command?.name === "compact", signal });
      if (!turn.cancelled && turn.result.transport) {
        const { phase, code } = turn.result.transport;
        log.warn("provider transport failed", { session: id, phase, code });
      }
      const outcome = outcomeOf(turn.result, turn.cancelled);
      if (outcome.notice) await channel.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: outcome.notice }, messageId: randomUUID() });
      return outcome.result;
    }),
    cancel: guard("session/cancel", async (params) => {
      prompts.get(params.sessionId)?.abort();
      sessions.cancel(params.sessionId);
    }),
    async fireScheduled(sessionId, job, channel) {
      const text = promptFor(job);
      try {
        // the scheduled prompt is shown as a message of the person, marked so a client can tell it from one they typed; nothing is sent if the turn cannot start
        const started = () =>
          channel.update(sessionId, {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
            messageId: randomUUID(),
            _meta: { sakuracode: { scheduled: { id: job.id, kind: job.kind } } },
          });
        const turn = await streamTurn(sessionId, channel, { text, images: [], compact: false, scheduled: true, started });
        try {
          const outcome = outcomeOf(turn.result, turn.cancelled);
          if (outcome.notice) await channel.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: outcome.notice }, messageId: randomUUID() });
        } catch (error) {
          await channel.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: error instanceof Error ? error.message : String(error) }, messageId: randomUUID() });
        }
        return turn.cancelled ? { ok: false } : outcomeOfRun(turn.result);
      } catch (error) {
        // a prompt of the person got in first: this run is skipped, it did not fail
        if (error instanceof AcpError && error.code === ErrorCode.busy) return { ok: true };
        log.warn(`scheduled job ${job.id} failed: ${error instanceof Error ? error.message : String(error)}`, { session: sessionId });
        return { ok: false };
      }
    },
  };
}
