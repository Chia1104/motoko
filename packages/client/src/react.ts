import { useCallback, useSyncExternalStore } from "react";

import type {
  AbortResult,
  ApprovalDecision,
  ApprovalOutcome,
  ContinueOptions,
  CreateSessionOptions,
  MotokoClient,
  MotokoSessionsState,
  MotokoSessionState,
  SessionInfo,
  StartSessionResult,
  SubmitInput,
  SubmitResult,
  WithdrawResult,
} from "./client.ts";

export interface MotokoSessionHandle extends MotokoSessionState {
  /**
   * `requestId` defaults to a fresh one. Pass your own to make a retry of the same message idempotent. Pass
   * `whenBusy: "steer"` to have the run going on read it after its current tool round.
   */
  submit(text: string, options?: Partial<Omit<SubmitInput, "text">>): Promise<SubmitResult>;
  /** Carries on a run that ended without an answer; `requestId` defaults to a fresh one. */
  continue(options?: Partial<ContinueOptions>): Promise<SubmitResult>;
  /** Takes back an input waiting in `view.queued`, whose `input` is for the message box when it is `withdrawn`. */
  withdraw(submissionId: string): Promise<WithdrawResult>;
  decide(decisions: readonly ApprovalDecision[]): Promise<ApprovalOutcome[]>;
  /** Stops the run. `withdrawn` lists the inputs that waited in `view.queued` but an ask's, to put back in the message box. */
  abort(): Promise<AbortResult>;
  /** Summarizes the session's older messages; `view.compaction` shows it going on, or why it failed. */
  compact(instructions?: string): Promise<void>;
}

/**
 * Follows `sessionId` over `client`, whichever transport it has. It gives the session view, folded from its events and
 * resumed from its cursor when the connection drops, and the calls on it. `status` is the follow's, and the run's is
 * `view.status`.
 */
export function useMotokoSession(client: MotokoClient, sessionId: string): MotokoSessionHandle {
  const follow = useCallback((onChange: () => void) => client.follow(sessionId, onChange), [client, sessionId]);
  const read = () => client.sessionState(sessionId);
  const state = useSyncExternalStore(follow, read, read);
  const submit = useCallback(
    (text: string, options?: Partial<Omit<SubmitInput, "text">>) =>
      client.submit(sessionId, { ...options, text, requestId: options?.requestId ?? crypto.randomUUID() }),
    [client, sessionId],
  );
  const decide = useCallback(
    (decisions: readonly ApprovalDecision[]) => client.approve(sessionId, decisions),
    [client, sessionId],
  );
  const carryOn = useCallback(
    (options?: Partial<ContinueOptions>) => client.continue(sessionId, options),
    [client, sessionId],
  );
  const withdraw = useCallback((submissionId: string) => client.withdraw(sessionId, submissionId), [client, sessionId]);
  const abort = useCallback(() => client.abort(sessionId), [client, sessionId]);
  const compact = useCallback((instructions?: string) => client.compact(sessionId, instructions), [client, sessionId]);
  return { ...state, submit, continue: carryOn, withdraw, decide, abort, compact };
}

export interface MotokoSessionsHandle extends MotokoSessionsState {
  /** Lists the sessions again. */
  refresh(): Promise<void>;
  /** `requestId` defaults to a fresh one. */
  create(options?: CreateSessionOptions): Promise<SessionInfo>;
  /** A new session with `text` as its first message; `requestId`, for both, defaults to a fresh one. */
  start(text: string, options?: { readonly requestId?: string }): Promise<StartSessionResult>;
  /** Names a session. `null` puts back its default title, the start of its first message. */
  rename(sessionId: string, title: string | null): Promise<SessionInfo>;
  remove(sessionId: string): Promise<void>;
}

/**
 * The instance's sessions over `client`: listed when the first component watches them, and changed by this client's
 * own creates, renames and deletes as they answer, so no component lists them again after one.
 */
export function useMotokoSessions(client: MotokoClient): MotokoSessionsHandle {
  const watch = useCallback((onChange: () => void) => client.watchSessions(onChange), [client]);
  const read = () => client.sessionsState();
  const state = useSyncExternalStore(watch, read, read);
  const refresh = useCallback(async () => void (await client.listSessions()), [client]);
  const create = useCallback((options?: CreateSessionOptions) => client.createSession(options), [client]);
  const start = useCallback(
    (text: string, options?: { readonly requestId?: string }) => client.startSession({ ...options, text }),
    [client],
  );
  const rename = useCallback(
    (sessionId: string, title: string | null) => client.renameSession(sessionId, title),
    [client],
  );
  const remove = useCallback((sessionId: string) => client.deleteSession(sessionId), [client]);
  return { ...state, refresh, create, start, rename, remove };
}
