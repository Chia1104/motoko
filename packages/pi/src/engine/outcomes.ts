import type { Conversation, SettledSubmissionRecord } from "@earendil-works/pi-durable";

import { replyAnswer } from "@chia1104/motoko-core";
import type { AgentDefinition, SubmissionOutcome } from "@chia1104/motoko-core";

import { failureOf } from "./transcriber.ts";
import { entryAt, runEndingOf } from "./watch.ts";

/** How a settled input or continue ended, in the words its run's `run:end` uses. */
export async function outcomeOf(
  conversation: Conversation,
  agent: AgentDefinition,
  record: SettledSubmissionRecord,
): Promise<SubmissionOutcome> {
  if (record.status === "done") {
    const [message] =
      (record.answer === undefined ? undefined : await entryAt(conversation, record.answer))?.model ?? [];
    return message?.role === "assistant"
      ? { status: "answered", ...replyAnswer(agent, message) }
      : { status: "answered", text: "" };
  }
  // An input that never reached the transcript was withdrawn, or dropped with an aborted run.
  if (record.type === "input" && record.entry === undefined) return { status: "unanswered", reason: "withdrawn" };
  const { reason, code, error } = failureOf(runEndingOf(record));
  return {
    status: "unanswered",
    reason,
    ...(code !== undefined && { code }),
    ...(error !== undefined && { error }),
  };
}
