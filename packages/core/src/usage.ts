import type { AssistantMessage } from "@earendil-works/pi-ai";

import type { Spent, UsageTotals } from "@chia1104/motoko-wire";

import type { SessionBudget } from "./session.ts";

export const noUsage = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

export const nothingSpent = (): Spent => ({ total: noUsage(), models: {} });

/** A usage report, pi-ai's (`cost.total`) or the wire's (`cost`), as totals. */
export function totalsOf(usage: {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
  readonly cost?: number | { readonly total: number } | undefined;
}): UsageTotals {
  const { cost } = usage;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    cost: typeof cost === "number" ? cost : (cost?.total ?? 0),
  };
}

const plus = (a: UsageTotals, b: UsageTotals): UsageTotals => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cost: a.cost + b.cost,
});

/** `spent` with `usage` added, as spent by `model` (`provider/modelId`) when it names one. */
export function addSpent(spent: Spent, usage: UsageTotals, model?: string): Spent {
  return {
    total: plus(spent.total, usage),
    models:
      model === undefined ? spent.models : { ...spent.models, [model]: plus(spent.models[model] ?? noUsage(), usage) },
  };
}

/** The sum of what several sessions spent. */
export function sumSpent(all: readonly Spent[]): Spent {
  let sum = nothingSpent();
  for (const spent of all) {
    const models = { ...sum.models };
    for (const [model, usage] of Object.entries(spent.models)) models[model] = plus(models[model] ?? noUsage(), usage);
    sum = { total: plus(sum.total, spent.total), models };
  }
  return sum;
}

/**
 * What a run's `replies` cost, which its `maxRunCost` holds the run to, with what its sub-agents spent and what its
 * tools reported, if the runtime records that. A reply whose
 * request failed does not count, since a runtime may keep none of a request it sent again.
 */
export const repliesCost = (replies: readonly AssistantMessage[]): number =>
  replies.reduce((cost, { stopReason, usage }) => (stopReason === "error" ? cost : cost + usage.cost.total), 0);

/** Every token the provider counted: input, output and the cache's reads and writes. */
export const tokensOf = (usage: UsageTotals): number => usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

/** Why a session with `budget` that `spent` this takes no more input, or `undefined` while it has budget left. */
export function overBudget(budget: SessionBudget | undefined, spent: Spent): string | undefined {
  if (budget === undefined) return undefined;
  const { total } = spent;
  if (budget.maxCost !== undefined && total.cost >= budget.maxCost) {
    return `a cost of ${total.cost} of its ${budget.maxCost}`;
  }
  const tokens = tokensOf(total);
  if (budget.maxTokens !== undefined && tokens >= budget.maxTokens)
    return `${tokens} of its ${budget.maxTokens} tokens`;
  return undefined;
}

const isLimit = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/**
 * A session's budget as a runtime stores it: checked, and copied into plain JSON. Throws a `TypeError` for one that is
 * not an object of `maxCost` and `maxTokens`, each a finite number of 0 or more when present.
 */
export function storedBudget(budget: SessionBudget): { maxCost?: number; maxTokens?: number } {
  const given: unknown = budget;
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    throw new TypeError("`budget` must be an object of `maxCost` and `maxTokens`");
  }
  const { maxCost, maxTokens, ...rest } = given as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !isLimit(maxCost) || !isLimit(maxTokens)) {
    throw new TypeError("`budget`'s `maxCost` and `maxTokens` must be finite numbers of 0 or more");
  }
  return {
    ...(maxCost !== undefined && { maxCost }),
    ...(maxTokens !== undefined && { maxTokens }),
  };
}
