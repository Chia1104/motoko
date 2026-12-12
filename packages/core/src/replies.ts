import { scopeKey } from "./scope.ts";
import type { StorageScope } from "./scope.ts";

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

/** The `requestId` a deferred call's `start` and `cancel` get. */
export const deferredRequestId = (scope: StorageScope, sessionId: string, toolCallId: string): string =>
  `deferred:${scopeKey(scope)}:${sessionId}:${toolCallId}`;

/** The answer to an ask whose input an abort dropped. */
export const DROPPED_ASK_ANSWER = { text: "The asked agent never answered.", isError: true } as const;

/**
 * The answer an agent that waited for a run reads when the run ended without one, `who` naming the agent that ran it:
 * the code of the run's `run:end`, or its reason, and its error.
 */
export function unansweredAnswer(
  who: string,
  end: { readonly reason: string; readonly code?: string | undefined; readonly error?: string | undefined },
): { readonly text: string; readonly isError: true } {
  const error = end.error === undefined ? "" : `: ${end.error}`;
  return { text: `${who} ended without an answer (${end.code ?? end.reason}${error}).`, isError: true };
}
