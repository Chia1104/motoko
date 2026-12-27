import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, LiveDoc } from "@earendil-works/pi-durable";
import type { ConversationId, EntryRecord, Harness, HookApi, LiveState, TaskId } from "@earendil-works/pi-durable";

import { uniqueCallId } from "@chia1104/motoko-core";
import type { ChildSession } from "@chia1104/motoko-wire";

const context = BACKGROUND_CONTEXT;

export type EpochMs = number;

/**
 * The number the calls of a reply go by in their unique ids: the task of the generation that made it, which `pi.live`
 * names from before the reply streams until its round ends. A reply an import carried has no task and goes by its entry,
 * whose id no task has, as pi-durable numbers entries and tasks in one sequence.
 */
export const roundOf = (reply: EntryRecord): number => reply.byTaskId ?? reply.id;

/** `pi.live` with its calls by their unique ids. */
export function withUniqueCalls(live: LiveState): LiveState {
  const round = live.run?.taskId;
  if (round === undefined) return live;
  const { tools, nestedTools } = live;
  return {
    ...live,
    ...(tools !== undefined && {
      tools: tools.map((slot) => ({ ...slot, callId: uniqueCallId(round, slot.callId) })),
    }),
    ...(nestedTools !== undefined && {
      nestedTools: nestedTools.map((slot) => ({
        ...slot,
        callId: uniqueCallId(round, slot.callId),
        parentCallId: uniqueCallId(round, slot.parentCallId),
      })),
    }),
  };
}

/** The unique id of the call `callId` of the round under way, for a tool or a hook that runs in it. */
export async function callIdIn(
  api: Pick<HookApi, "conversationId" | "snapshot">,
  callId: string,
  context: Context,
): Promise<string> {
  const round = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.taskId;
  if (round === undefined) throw new Error(`Call ${callId} runs outside a run`);
  return uniqueCallId(round, callId);
}

type CallRecord =
  | {
      kind: "delegate";
    }
  | {
      kind: "reply";
      /** The call's task, which its reply goes to. */
      taskId: TaskId;
      token: string;
      until: EpochMs;
      repliedAt?: EpochMs;
    }
  | {
      kind: "app";
    };

/** What the calls that started keep, by their unique ids. */
export type Calls = Readonly<Record<string, CallRecord>>;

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
