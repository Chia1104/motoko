import type { EntryId, EntryRecord, Harness, SettledSubmissionRecord } from "@earendil-works/pi-durable";

import { replyAnswer } from "@chia1104/motoko-core";
import type { AgentDefinition, SubmissionOutcome } from "@chia1104/motoko-core";

import { unansweredEnd } from "./answers.ts";

/** How a settled input or continue ended, in the words its run's `run:end` uses. `read` gives the entry of its answer. */
export async function outcomeOf(
  harness: Harness,
  agent: AgentDefinition,
  record: SettledSubmissionRecord,
  read: (id: EntryId) => Promise<EntryRecord | undefined>,
): Promise<SubmissionOutcome> {
  if (record.status === "done") {
    const [message] = (record.answer === undefined ? undefined : await read(record.answer))?.model ?? [];
    return message?.role === "assistant"
      ? { status: "answered", ...replyAnswer(agent, message) }
      : { status: "answered", text: "" };
  }
  const end = await unansweredEnd(harness, record);
  if (end === undefined) return { status: "unanswered", reason: "withdrawn" };
  const { reason, code, error } = end;
  return {
    status: "unanswered",
    reason,
    ...(code !== undefined && { code }),
    ...(error !== undefined && { error }),
  };
}
