import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, GenerationTask, hook, LiveDoc, UsageDoc } from "@earendil-works/pi-durable";
import type { ConversationId, DocumentReader, Harness, HookRegistration } from "@earendil-works/pi-durable";

import { addSpent, BudgetExceededError, nothingSpent, overBudget, sumSpent, totalsOf } from "@chia1104/motoko-core";
import type { Spent } from "@chia1104/motoko-core";

import { idFromString } from "../ids.ts";

import { ImportedDoc } from "./history.ts";
import { SessionsDoc, withChildren } from "./sessions.ts";
import type { SessionsState } from "./sessions.ts";

const context = BACKGROUND_CONTEXT;

/**
 * What one session spent: what an import carried, and pi-durable's `pi.usage`, which it adds to in the commit that
 * records each response: its model requests by model, failed and aborted ones and compactions' included, and what its
 * tools reported.
 */
async function spentOf(reader: DocumentReader, conversationId: ConversationId): Promise<Spent> {
  const state = await reader.snapshot(UsageDoc, conversationId, context);
  // A session an import made counts on from what it spent in the runtime it came from.
  let spent = (await reader.snapshot(ImportedDoc, conversationId, context))?.spent ?? nothingSpent();
  for (const [model, usage] of Object.entries(state?.models ?? {})) spent = addSpent(spent, totalsOf(usage), model);
  for (const usage of Object.values(state?.tools ?? {})) spent = addSpent(spent, totalsOf(usage));
  return spent;
}

/** What the sessions of `ids` spent. */
export async function sessionsSpent(reader: DocumentReader, ids: readonly string[]): Promise<Spent> {
  const conversations = ids.flatMap((id) => idFromString<ConversationId>(id) ?? []);
  return sumSpent(await Promise.all(conversations.map((id) => spentOf(reader, id))));
}

/** What a session spent, its child sessions' included. */
export const familySpent = (reader: DocumentReader, sessions: SessionsState | undefined, sessionId: string) =>
  sessionsSpent(reader, withChildren(sessions?.sessions ?? {}, sessionId));

/**
 * Throws `BudgetExceededError` for an input to a session that spent its budget. A request admitted already passes, so
 * its retry returns the first submission.
 */
export async function refuseOverBudget(
  harness: Harness,
  sessions: SessionsState | undefined,
  conversationId: ConversationId,
  requestId: string,
): Promise<void> {
  const sessionId = String(conversationId);
  const budget = sessions?.sessions[sessionId]?.budget;
  if (budget === undefined) return;
  const known = await harness.commit((tx) => tx.submissionByRequest(conversationId, requestId), context);
  if (known !== undefined) return;
  const spent = overBudget(budget, await familySpent(harness, sessions, sessionId));
  if (spent !== undefined) throw new BudgetExceededError(sessionId, spent);
}

/**
 * The inputs of the runs a budget stopped before their first request, each with the error its run ended with. The stop
 * aborts the session, so pi-durable settles such a run's inputs as aborted, and this says why.
 */
export const BudgetStopsDoc = defineDoc<{ stopped: Record<string, string> }>({
  kind: "runtime.budget",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ stopped: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** The error of the run a budget stopped, if it stopped the run that took one of `inputs`. */
export async function budgetStopOf(
  reader: DocumentReader,
  conversationId: ConversationId,
  inputs: readonly number[],
): Promise<string | undefined> {
  const stopped = (await reader.snapshot(BudgetStopsDoc, conversationId, context))?.stopped ?? {};
  return inputs.map((id) => stopped[String(id)]).find((error) => error !== undefined);
}

/**
 * Stops a run of a session that spent its budget before the run's first request. It records why for the run's inputs
 * and aborts the session, which ends the run without the request and withdraws the inputs queued behind it, since no
 * later run would take them. `harness` resolves once the instance's Harness is open, which starts runs as it opens.
 */
export function budgetGate(harness: Promise<Harness>): HookRegistration {
  return hook(GenerationTask, {
    async beforeRequest(_request, api, request) {
      const { conversationId } = api;
      const run = (await api.snapshot(LiveDoc, conversationId, request))?.run;
      if (run === undefined || run.turns > 0) return undefined;
      const sessions = await api.snapshot(SessionsDoc, request);
      const sessionId = String(conversationId);
      const budget = sessions?.sessions[sessionId]?.budget;
      if (budget === undefined) return undefined;
      const spent = overBudget(budget, await familySpent(api, sessions, sessionId));
      if (spent === undefined) return undefined;
      const stop = new BudgetExceededError(sessionId, spent);
      const open = await harness;
      await open.commit(async (tx) => {
        const { stopped } = await tx.doc(BudgetStopsDoc, conversationId);
        for (const input of run.inputs) stopped[String(input)] = stop.message;
      }, request);
      // Only a Harness that closes or fails rejects it, which cuts this request off too; the run's next open stops it.
      void (await open.conversation(conversationId, request))?.abort(context).catch(() => undefined);
      const signal = request.abortSignal;
      if (signal !== undefined && !signal.aborted) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
      throw signal?.reason ?? stop;
    },
  });
}
