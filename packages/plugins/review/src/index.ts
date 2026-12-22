import type { Decision, LlmClient, Log, PauseReason, Plugin, Tool, ToolCall, Usage } from "@sakura/kernel";
import { runChain } from "./chain.ts";
import type { Authorizer, ChainResult } from "./chain.ts";
import { createHardRules, irreversibleRules } from "./hard-rules.ts";
import { resolvePolicy } from "./policy.ts";
import type { PolicyInput } from "./policy.ts";
import { createReviewer } from "./reviewer.ts";
import type { ReviewerLimits } from "./reviewer.ts";

export type { Authorizer, Verdict } from "./chain.ts";
export type { PolicyInput } from "./policy.ts";
export type { ReviewerLimits } from "./reviewer.ts";

export interface BreakerOptions {
  /** Stop the run after this many refusals in a row. */
  consecutive?: number;
  /** Stop the run after `denies` refusals among the last `size` reviews. */
  window?: { size: number; denies: number };
}

export type ReviewOptions = ReviewPolicyOptions &
  (
    | { llm: LlmClient; manual?: never; irreversibleOnly?: never }
    /** A person answers each call; only an irreversible command is refused without asking. */
    | { manual: Authorizer; llm?: never; irreversibleOnly?: never }
    /** Nothing is reviewed; only an irreversible command is refused (deleting the root or home directory, formatting a disk, shutting down). */
    | { irreversibleOnly: true; llm?: never; manual?: never }
  );

interface ReviewPolicyOptions {
  policy?: PolicyInput;
  /**
   * By default a read-only command or tool that points outside the working directory is not allowed by the hard rules but sent to the reviewer.
   * `false` removes that rule, for an application where the agent works on the whole machine and has no working directory in that sense. The other rules
   * stay: commands that write, expansions the text cannot show, credentials and the catastrophic patterns.
   */
  directoryRules?: boolean;
  /** Extra authorizers, asked after the hard rules and before the reviewer. */
  authorizers?: Authorizer[];
  timeoutMs?: number;
  /**
   * How big the reviewer's conversation may get and what goes into it (see ReviewerLimits; every field is optional). The conversation only grows, so the
   * provider's cache works, until it passes `maxThreadTokens` (default 24000); then a new one starts with the goal, the project instructions, the latest
   * user messages and a digest of the latest verdicts, which costs one cache miss. A value that is not a whole number of at least 1 throws here.
   */
  limits?: Partial<ReviewerLimits>;
  /** Off unless given. When it trips, refusals continue and the run is paused for the owner to look at. */
  breaker?: BreakerOptions;
}

/** What a plugin needs to ask for a review of a call it makes itself (the log, a way to stop, and a way to find tools by name). */
export interface AuthorizeContext {
  log: Log;
  signal: AbortSignal;
  tool(name: string): Tool | undefined;
  /** The working directory the call runs in (optional; without it any absolute path counts as outside). */
  cwd?: string;
}

export interface ReviewPlugin extends Plugin {
  /**
   * The same review a tool call gets from the loop, for calls that do not pass through it (a script that calls tools, for example).
   * Hand this function to such a plugin as an option. The decision is counted for the run's breaker and shown as a `review` event, like any other.
   */
  authorize(call: ToolCall, context: AuthorizeContext): Promise<Extract<Decision, { kind: "allow" | "deny" }>>;
  /**
   * Stops the loop from reviewing calls to this tool itself. For a tool that only runs other tools and has each of them reviewed through `authorize`
   * (code mode's `run_code`), so one script is not reviewed twice. `createAgent` does this for code mode; a plugin wired by hand is reviewed as a whole unless told.
   */
  exempt(toolName: string): void;
}

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, inner) => (inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b))) : inner));

/** The end of the chain when nothing is reviewed. */
const unreviewed: Authorizer = { name: "unreviewed", review: async () => ({ kind: "allow" }) };

interface RunState {
  /** Actions the reviewer allowed, with its reason. A refusal is not kept: the same action is judged again, because what was said since may allow it. */
  allowed: Map<string, string>;
  recent: boolean[]; // true = refused
  consecutive: number;
  tripped: boolean;
}

/**
 * Reviews tool calls using the manual authorizer or the automatic chain of hard rules, extra authorizers, and a model.
 * Irreversible commands are refused by rule in every mode.
 * A refusal goes back to the agent as a tool error so it can choose another way.
 */
export function reviewPlugin(options: ReviewOptions): ReviewPlugin {
  const states = new WeakMap<Log, RunState>();
  const fresh = (): RunState => ({ allowed: new Map(), recent: [], consecutive: 0, tripped: false });
  const chain = options.irreversibleOnly
    ? [irreversibleRules, unreviewed]
    : options.manual
      ? [irreversibleRules, options.manual]
      : [
          createHardRules({ directoryRules: options.directoryRules !== false }),
          ...(options.authorizers ?? []),
          createReviewer({
            llm: options.llm,
            policy: resolvePolicy(options.policy),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            ...(options.limits ? { limits: options.limits } : {}),
          }),
        ];

  function record(state: RunState, refused: boolean): void {
    state.recent.push(refused);
    if (state.recent.length > (options.breaker?.window?.size ?? 50)) state.recent.shift();
    state.consecutive = refused ? state.consecutive + 1 : 0;
    const { consecutive, window } = options.breaker ?? {};
    if ((consecutive !== undefined && state.consecutive >= consecutive) || (window !== undefined && state.recent.filter(Boolean).length >= window.denies)) state.tripped = true;
  }

  // one plugin object may serve several kernels (an agent and its sub-agents), so what a kernel gives is kept with its conversation
  const emitters = new WeakMap<Log, (data: unknown) => void>();
  let first: ((data: unknown) => void) | undefined; // the agent's own, for a conversation no kernel has shown us
  const exempted = new Set<string>();

  /** Every decision is written to the conversation log as a `custom` entry (never shown to the model) and what the reviewer spent as a `usage` entry. */
  async function writeRecord(log: Log, call: ToolCall, result: ChainResult, technical: boolean, latencyMs: number, usage: Usage | undefined): Promise<void> {
    try {
      await log.append({
        type: "custom",
        customType: "review",
        data: {
          callId: call.id,
          tool: call.name,
          outcome: result.kind,
          decidedBy: result.decidedBy,
          reason: result.reason,
          latencyMs,
          ...(technical ? { technical } : {}),
          ...(usage ? { usage } : {}),
        },
      });
      if (usage && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0) await log.append({ type: "usage", kind: "review", usage });
    } catch {
      // the decision matters more than its record; the same facts go out as a `review` event
    }
  }

  async function authorize(call: ToolCall, context: AuthorizeContext): Promise<Extract<Decision, { kind: "allow" | "deny" }>> {
    const state = states.get(context.log) ?? fresh();
    states.set(context.log, state);
    if (state.tripped) return { kind: "deny", reason: "Too many actions were refused in this run, so further actions are blocked until the owner looks at it." };

    const key = `${call.name}\u0000${stable(call.args)}`;
    // the same words act on another page or message the next time, so an action outside this machine is judged every time
    const effect = context.tool(call.name)?.effect;
    const remembers = effect !== "network" && effect !== "irreversible";
    const cached = state.allowed.get(key);
    const started = Date.now();
    const result: ChainResult =
      cached !== undefined
        ? { kind: "allow", reason: cached, decidedBy: "cache" }
        : await runChain(chain, call, { log: context.log, signal: context.signal, tool: context.tool, ...(context.cwd !== undefined ? { cwd: context.cwd } : {}) });
    if (result.decidedBy === unreviewed.name) return { kind: "allow" }; // nobody judged it, so there is no decision to record or show
    const technical = result.technical === true;
    if (cached === undefined) {
      if (remembers && result.decidedBy === "reviewer" && result.kind === "allow") state.allowed.set(key, result.reason);
      record(state, result.kind === "deny");
    }
    await writeRecord(context.log, call, result, technical, Date.now() - started, result.usage);
    (emitters.get(context.log) ?? first)?.({
      kind: "review",
      tool: call.name,
      callId: call.id,
      outcome: result.kind,
      decidedBy: result.decidedBy,
      reason: result.reason,
      ...(technical ? { technical } : {}),
    });

    if (result.kind === "allow") return { kind: "allow" };
    if (technical)
      return { kind: "deny", reason: `${result.reason} This was a failure of the review, not a decision about the action. Trying the same action again is fine; if it keeps failing, tell the user.` };
    if (result.decidedBy === irreversibleRules.name)
      return {
        kind: "deny",
        reason: `${result.reason} Do not try the same action again, and no approval changes that: choose another approach, or give the user the exact command so that they can run it themselves.`,
      };
    return {
      kind: "deny",
      reason: `${result.reason} Do not try the same action again; choose another approach. If the action is needed, ask the user to approve it explicitly, naming exactly what it does (the files, hosts or data it touches) and that it cannot be undone when that is so.`,
    };
  }

  return {
    name: "review",
    compensates: "models act without anyone checking the risky ones",
    authorize,
    exempt: (toolName) => void exempted.add(toolName),
    async prepare({ log }) {
      states.set(log, fresh()); // decisions are remembered within one run only
    },
    setup(api) {
      first ??= api.emit;
      api.on("tool.before", (call: ToolCall, context) => {
        emitters.set(context.log, api.emit);
        return exempted.has(call.name) ? undefined : authorize(call, { log: context.log, signal: context.signal, tool: context.tool, cwd: context.env.cwd });
      });
      api.on("turn.end", ({ log }) => (states.get(log)?.tripped ? { pause: "approval" as PauseReason } : undefined));
    },
  };
}
