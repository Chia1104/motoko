import type { Call, CallError, CallErrorCode, CallMethod, CallResult } from "@chia1104/motoko-wire";

import {
  ApprovalNotPendingError,
  BudgetExceededError,
  InstanceClosedError,
  InvalidCursorError,
  InvalidRequestError,
  LeaseHeldError,
  ReplyNotPendingError,
  SessionBusyError,
  SessionNotFoundError,
  SessionOwnedError,
} from "./errors.ts";
import type { MotokoInstance, SessionOptions } from "./session.ts";

/** What the server, not the call, decides about a call it runs. */
export interface RunCallOptions {
  /**
   * What a session `createSession` makes runs with. Asked for each `createSession`, a retry's too, whose first session
   * stands as it was made. A call carries only its request ID, so no caller chooses these.
   */
  readonly sessionOptions?: () => Omit<SessionOptions, "requestId"> | Promise<Omit<SessionOptions, "requestId">>;
}

const handlers: {
  readonly [M in CallMethod]: (
    instance: MotokoInstance,
    params: Call<M>["params"],
    options: RunCallOptions,
  ) => Promise<CallResult<M>>;
} = {
  createSession: async (instance, { requestId }, { sessionOptions }) =>
    instance.createSession({ ...(await sessionOptions?.()), ...(requestId !== undefined && { requestId }) }),
  listSessions: (instance) => instance.listSessions(),
  getSession: (instance, { sessionId }) => instance.session(sessionId).info(),
  submit: (instance, { sessionId, text, images, requestId, whenBusy, replyTo }) =>
    instance.session(sessionId).submit({
      text,
      ...(images !== undefined && { images }),
      requestId,
      ...(whenBusy !== undefined && { whenBusy }),
      ...(replyTo !== undefined && { replyTo }),
    }),
  continue: (instance, { sessionId, requestId }) => instance.session(sessionId).continue({ requestId }),
  approve: (instance, { sessionId, decisions }) =>
    instance.session(sessionId).approve(
      decisions.map(({ toolCallId, approved, comment }) => ({
        toolCallId,
        approved,
        ...(comment !== undefined && { comment }),
      })),
    ),
  reply: (instance, { sessionId, toolCallId, token, text, isError }) =>
    instance.session(sessionId).reply({ toolCallId, token, text, ...(isError !== undefined && { isError }) }),
  abort: (instance, { sessionId }) => instance.session(sessionId).abort(),
  usage: (instance, { sessionId }) => instance.session(sessionId).usage(),
  contextTokens: (instance, { sessionId }) => instance.session(sessionId).contextTokens(),
  image: async (instance, { sessionId, ref }) => {
    const data = await instance.session(sessionId).image(ref);
    return data === undefined ? null : { data };
  },
  withdraw: (instance, { sessionId, submissionId }) => instance.session(sessionId).withdraw(submissionId),
  compact: async (instance, { sessionId, instructions }) => {
    await instance.session(sessionId).compact(instructions === undefined ? {} : { instructions });
    return null;
  },
  renameSession: (instance, { sessionId, title }) => instance.session(sessionId).rename(title),
  deleteSession: async (instance, { sessionId }) => {
    await instance.session(sessionId).delete();
    return null;
  },
};

/** Runs one parsed call on `instance`. It rejects with what the instance threw, which `callErrorOf` reads. */
export async function runCall<M extends CallMethod>(
  instance: MotokoInstance,
  call: Call<M>,
  options: RunCallOptions = {},
): Promise<CallResult<M>> {
  return handlers[call.method](instance, call.params, options);
}

const CODES: readonly (readonly [abstract new (...args: never[]) => Error, CallErrorCode])[] = [
  [InvalidRequestError, "invalid_request"],
  [SessionNotFoundError, "session_not_found"],
  [SessionBusyError, "session_busy"],
  [SessionOwnedError, "session_owned"],
  [ApprovalNotPendingError, "approval_not_pending"],
  [ReplyNotPendingError, "reply_not_pending"],
  [BudgetExceededError, "budget_exceeded"],
  [InvalidCursorError, "invalid_cursor"],
  [InstanceClosedError, "instance_closed"],
];

/**
 * What a call that failed with `error` answers. It is `undefined` for an error that is not one of the runtime's. Such
 * an error is not the client's to read, so the transport reports it and answers `internal`.
 */
export function callErrorOf(error: unknown): CallError | undefined {
  // A store's `LeaseHeldError` names the holder, such as a node's internal URL.
  if (error instanceof LeaseHeldError) return { code: "lease_held", message: "Another writer holds this instance" };
  for (const [type, code] of CODES) if (error instanceof type) return { code, message: error.message };
  return undefined;
}
