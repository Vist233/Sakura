import type { Kernel, Log, Plugin, UsageTotals } from "@sakura/kernel";

const FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/**
 * Puts what one sub-agent spends on the account of the agent that started it: a `usage` entry in the agent's log after each turn, so the agent's usage()
 * and limits count it, and a pause when a turn reaches the agent's limit. `follow` also counts a turn that did not come to its end (it was cancelled).
 */
export function chargeTo(parent: Log, usageOf: (log: Log) => Promise<UsageTotals>, isSpent: (totals: UsageTotals) => boolean): { plugin: Plugin; follow(child: Kernel): Kernel } {
  let charged: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
  let known = false; // whether what its conversation had spent before (an earlier time the session was open) is in `charged`: that was charged then
  let account: UsageTotals | undefined; // of the parent, all of its sub-agents included, as last read

  /** Charges what is new in the sub-agent's totals. The account counts it at once, before the entry is written. */
  async function charge(totals: UsageTotals): Promise<void> {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const field of FIELDS) usage[field] = totals[field] - charged[field];
    charged = totals;
    if (FIELDS.every((field) => usage[field] === 0)) return;
    if (account) for (const field of FIELDS) account[field] += usage[field];
    await parent.append({ type: "usage", kind: "sub_agent", usage });
    account = await usageOf(parent);
  }

  return {
    plugin: {
      name: "charge",
      async prepare({ log }) {
        if (!known) charged = await usageOf(log);
        known = true;
        account = await usageOf(parent);
      },
      setup(api) {
        api.on("turn.end", ({ totals }) => {
          void charge(totals).catch(() => undefined);
          return account && isSpent(account) ? { pause: "budget" } : undefined;
        });
      },
    },
    follow: (child) => ({
      ...child,
      run(log, input, options) {
        const handle = child.run(log, input, options);
        const result = handle.result.then(async (ended) => {
          await charge(await child.usage(log)).catch(() => undefined);
          return ended;
        });
        return { ...handle, result };
      },
    }),
  };
}
