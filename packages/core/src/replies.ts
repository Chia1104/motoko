import { publicRunError } from "@chia1104/motoko-wire";

import { backoffOption } from "./async.ts";
import type { Backoff } from "./async.ts";
import { scopeKey } from "./scope.ts";
import type { StorageScope } from "./scope.ts";
import type { RunAnswer, UnansweredReason } from "./session.ts";
import type { ToolDefinition } from "./tool.ts";

/** A deferred call's reply token: 24 random bytes in hex. */
export function newReplyToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether `given` is the reply token `expected`, in a time that does not depend on where they differ. */
export function sameReplyToken(expected: string, given: string): boolean {
  let diff = expected.length ^ given.length;
  for (let index = 0; index < expected.length; index += 1) {
    diff |= expected.charCodeAt(index) ^ (given.charCodeAt(index) || 0);
  }
  return diff === 0;
}

/**
 * The `requestId` a call of a tool of `kind` gets, the same in every run of it. `session` tells the session from every
 * other, also from one of another store and from the one an import copied it from.
 */
export const callRequestId = (
  kind: ToolDefinition["kind"],
  scope: StorageScope,
  session: string,
  toolCallId: string,
): string => `${kind}:${scopeKey(scope)}:${session}:${toolCallId}`;

/**
 * How a runtime tries an ask's answer that `deliverReply` failed to deliver again: after `firstMs`, then twice as long
 * each time, up to `maxMs`, until `giveUpMs` after its first try.
 */
export interface ReplyRetry extends Backoff {
  readonly giveUpMs: number;
}

/** What a runtime's `replyRetry` defaults to: from 1 s, doubling, up to 5 min, until a day after the first try. */
export const REPLY_RETRY: ReplyRetry = { firstMs: 1_000, maxMs: 5 * 60_000, giveUpMs: 24 * 60 * 60_000 };

/**
 * A runtime's `replyRetry` option, each field left out given `REPLY_RETRY`'s. `giveUpMs` may be `Infinity`, which never
 * gives up. Throws a TypeError for a value out of range.
 */
export function replyRetryOption(given: Partial<ReplyRetry> | undefined): ReplyRetry {
  const giveUpMs = given?.giveUpMs ?? REPLY_RETRY.giveUpMs;
  if (!(typeof giveUpMs === "number" && giveUpMs >= 0)) {
    throw new TypeError("`replyRetry.giveUpMs` must be a number of milliseconds of 0 or more, or Infinity");
  }
  return { ...backoffOption("replyRetry", given, REPLY_RETRY), giveUpMs };
}

/**
 * The error a runtime reports, as the last `reply_failed`, for a delivery whose step came later than `giveUpMs` after
 * its first try, which it gives up without trying.
 */
export const REPLY_DEADLINE_PASSED = "The delivery's giveUpMs passed before its next try";

/** The answer to an ask whose input an abort dropped. */
export const DROPPED_ASK_ANSWER = {
  text: "The asked agent never answered.",
  isError: true,
  reason: "withdrawn",
} as const satisfies RunAnswer;

/**
 * The answer an agent that waited for a run gets when the run ended without one, `who` naming the agent that ran it.
 * It has the reason and the code of the run's `run:end`. Its text says the code, or the reason, and the error when that
 * is in Motoko's own words. A model may repeat what it reads to anyone, so a provider's words stay out.
 */
export function unansweredAnswer(
  who: string,
  end: { readonly reason: UnansweredReason; readonly code?: string | undefined; readonly error?: string | undefined },
): RunAnswer {
  const { reason, code } = end;
  const error = publicRunError(end);
  const why = error === undefined ? "" : `: ${error}`;
  return {
    text: `${who} ended without an answer (${code ?? reason}${why}).`,
    isError: true,
    reason,
    ...(code !== undefined && { code }),
  };
}
