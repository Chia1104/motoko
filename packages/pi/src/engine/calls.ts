import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";

import type { ChildSession } from "@chia1104/motoko-wire";

const context = BACKGROUND_CONTEXT;

export type EpochMs = number;

type CallRecord = {
  /**
   * A model may give two calls of one conversation the same id, so a record holds only for the call whose task it
   * names.
   */
  taskId: number;
} & (
  | {
      kind: "delegate";
    }
  | {
      kind: "reply";
      token: string;
      until: EpochMs;
      repliedAt?: EpochMs;
    }
  | {
      kind: "app";
    }
);

export type Calls = Readonly<Record<string, CallRecord>>;

export function startedCall(calls: Calls, callId: string, taskId: number | undefined): CallRecord | undefined {
  const record = calls[callId];
  return record !== undefined && record.taskId === taskId ? record : undefined;
}

export const CallsDoc = defineDoc<{ calls: Record<string, CallRecord> }>({
  kind: "runtime.calls",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ calls: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

const CHILDREN = "motoko.children";

/**
 * The details a delegate's call keeps in pi-durable: the child sessions it made beside the details its `start` or
 * `finish` gave. So one field of pi-durable's holds both, as a call an abort cuts off keeps its details.
 */
export const delegateDetails = (children: readonly ChildSession[], details?: JsonValue): JsonValue => ({
  [CHILDREN]: children.map(({ key, sessionId, agent }) => ({ key, sessionId, agent })),
  ...(details !== undefined && { details }),
});

/** What a call's stored details show: the child sessions a delegate's call made, and the tool's own details. */
export function shownDetails(stored: unknown): { readonly children?: ChildSession[]; readonly details?: unknown } {
  if (stored === undefined) return {};
  if (typeof stored !== "object" || stored === null || !(CHILDREN in stored)) return { details: stored };
  // SAFETY: `delegateDetails` alone writes the key.
  const kept = stored as { readonly [CHILDREN]: ChildSession[]; readonly details?: unknown };
  return {
    ...(kept[CHILDREN].length > 0 && { children: kept[CHILDREN] }),
    ...(kept.details !== undefined && { details: kept.details }),
  };
}

export async function callsOf(harness: Harness, conversationId: ConversationId): Promise<Calls> {
  return (await harness.snapshot(CallsDoc, conversationId, context))?.calls ?? {};
}
