import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineSignal, LiveDoc } from "@earendil-works/pi-durable";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";

import { ReplyNotPendingError, sameReplyToken } from "@chia1104/motoko-core";
import type { ReplyInput, ReplyResult } from "@chia1104/motoko-core";

import { CallsDoc, startedCall } from "./calls.ts";

const context = BACKGROUND_CONTEXT;

export const ReplySignal = defineSignal({
  name: "runtime.reply",
  version: 1,
  schema: obj({ text: str(), isError: bool() }),
});

export const REPLY_KEY = "reply";

export async function applyReply(
  harness: Harness,
  conversationId: ConversationId,
  input: ReplyInput,
): Promise<ReplyResult> {
  const { toolCallId } = input;
  const live = await harness.snapshot(LiveDoc, conversationId, context);
  const taskId = live?.tools?.find((slot) => slot.callId === toolCallId)?.taskId;
  return harness.commit(async (tx): Promise<ReplyResult> => {
    // Read the documents first, because `tx.signal` reads the task, and that read must come before the commit's first
    // table write.
    const calls = await tx.doc(CallsDoc, conversationId);
    const record = calls.calls[toolCallId];
    if (record?.kind !== "reply" || !sameReplyToken(record.token, input.token))
      throw new ReplyNotPendingError(toolCallId);
    if (record.repliedAt !== undefined) return { outcome: "already_replied" };
    if (taskId === undefined || startedCall(calls.calls, toolCallId, taskId) !== record) {
      throw new ReplyNotPendingError(toolCallId);
    }
    const delivered = await tx.signal(taskId, ReplySignal, REPLY_KEY, {
      text: input.text,
      isError: input.isError ?? false,
    });
    if (delivered === "duplicate") return { outcome: "already_replied" };
    if (delivered !== "delivered") throw new ReplyNotPendingError(toolCallId);
    record.repliedAt = Date.now();
    return { outcome: "applied" };
  }, context);
}
