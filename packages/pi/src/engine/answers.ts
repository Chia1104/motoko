import type { Message } from "@earendil-works/pi-ai";
import type { DocumentReader, EntryId, SettledSubmissionRecord } from "@earendil-works/pi-durable";

import { replyAnswer, unansweredAnswer } from "@chia1104/motoko-core";
import type { AgentDefinition, JsonValue, RunAnswer } from "@chia1104/motoko-core";

import { failureOf, stoppedOr } from "./transcriber.ts";
import { budgetStopOf } from "./usage.ts";
import { runEndingOf } from "./watch.ts";

export interface Answer extends RunAnswer {
  /** The answer as JSON, for an agent with an `output` that gave one it takes. */
  readonly data?: JsonValue;
}

/**
 * How the run that took an unanswered submission ended, in the words of its `run:end`, or `undefined` for an input no
 * run took: one withdrawn, or dropped with an aborted run or one a budget stopped.
 */
export async function unansweredEnd(
  reader: DocumentReader,
  record: Extract<SettledSubmissionRecord, { readonly status: "unanswered" }>,
): Promise<ReturnType<typeof failureOf> | undefined> {
  if (record.type === "input" && record.entry === undefined) return undefined;
  const ending = runEndingOf(record);
  const stop = ending.reason === "aborted" ? await budgetStopOf(reader, record.conversationId, [record.id]) : undefined;
  return failureOf(stoppedOr(ending, stop));
}

/** The answer of the run that settled `record`, by `agent`, as the model or agent that waited for it reads it. */
export async function answerOf(
  agent: AgentDefinition,
  record: SettledSubmissionRecord,
  read: (id: EntryId) => Promise<{ readonly model?: readonly Message[] } | undefined>,
  who: string,
  reader: DocumentReader,
): Promise<Answer> {
  if (record.status !== "done") {
    const end = await unansweredEnd(reader, record);
    return end === undefined
      ? { text: `${who} never answered.`, isError: true, reason: "withdrawn" }
      : unansweredAnswer(who, end);
  }
  const [message] = (record.answer === undefined ? undefined : await read(record.answer))?.model ?? [];
  if (message?.role !== "assistant")
    return { text: `${who}'s answer could not be read.`, isError: true, reason: "error" };
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    // The provider's words stay out of what a model reads, as in `unansweredAnswer`.
    return { text: `${who}'s answer failed.`, isError: true, reason: message.stopReason };
  }
  return { ...replyAnswer(agent, message), isError: false };
}
