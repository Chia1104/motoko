import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";

import { storedChildren } from "@chia1104/motoko-core";
import type { ChildSession } from "@chia1104/motoko-wire";

const context = BACKGROUND_CONTEXT;

export type EpochMs = number;

// This is a type alias, not an interface, because the document must be a pi `JsonObject`, and only an alias has the
// implicit index signature that `JsonObject` takes.
// oxlint-disable-next-line typescript/consistent-type-definitions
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
  version: 2,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ calls: {} }),
  // SAFETY: version 1 kept a delegate's child session in its record, which nothing reads, so a document of it is one of
  // version 2 as it is.
  migrate: (value) => value as { calls: Record<string, CallRecord> },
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

/**
 * What a call's stored details show: the child sessions a delegate's call made, and the tool's own details. `delegate`
 * says the session's agent has the call's tool as a delegate.
 */
export function shownDetails(
  stored: unknown,
  delegate: boolean,
): { readonly children?: ChildSession[]; readonly details?: unknown } {
  if (stored === undefined) return {};
  if (typeof stored !== "object" || stored === null) return { details: stored };
  if (!(CHILDREN in stored)) {
    if (!delegate || !("sessionId" in stored) || !("agent" in stored)) return { details: stored };
    // SAFETY: a delegate's call that ran before a call could make several kept its one child as its details.
    return { children: [...storedChildren(stored as { readonly sessionId: string; readonly agent: string })] };
  }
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
