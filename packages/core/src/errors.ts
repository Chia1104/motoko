import type { StorageScope } from "./scope.ts";

/** Base class of the errors the runtime throws on purpose. */
export class MotokoRuntimeError extends Error {
  override readonly name: string = "MotokoRuntimeError";
}

/** Acquiring a scope's lease fails with this while another writer holds it. */
export class LeaseHeldError extends MotokoRuntimeError {
  override readonly name = "LeaseHeldError";
  readonly scope: StorageScope;
  constructor(scope: StorageScope) {
    super(`Another writer holds agent instance ${scope.kind}/${scope.name}`);
    this.scope = scope;
  }
}

/** The instance lost its lease, or the runtime was closed, so nothing is written through it any more. */
export class InstanceClosedError extends MotokoRuntimeError {
  override readonly name = "InstanceClosedError";
  readonly scope: StorageScope;
  readonly reason: "closed" | "lease_lost" | "failed";
  constructor(scope: StorageScope, reason: "closed" | "lease_lost" | "failed") {
    const why = reason === "closed" ? "" : reason === "lease_lost" ? ": its lease was lost" : ": its storage failed";
    super(`Agent instance ${scope.kind}/${scope.name} is closed${why}`);
    this.scope = scope;
    this.reason = reason;
  }
}

export class SessionNotFoundError extends MotokoRuntimeError {
  override readonly name = "SessionNotFoundError";
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`Session ${sessionId} not found`);
    this.sessionId = sessionId;
  }
}

/**
 * A `submit`, `continue`, `withdraw`, `configure`, `compact`, `rename` or `delete` of a child session. Only its
 * delegate submits to it, and it goes with its parent.
 */
export class SessionOwnedError extends MotokoRuntimeError {
  override readonly name = "SessionOwnedError";
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`Session ${sessionId} is a child session: its delegate's call owns it`);
    this.sessionId = sessionId;
  }
}

/**
 * A `submit` or `continue` of a session that spent its budget, its child sessions' spending included. Nothing is
 * admitted. `configure` with a higher `budget` lets the session go on.
 */
export class BudgetExceededError extends MotokoRuntimeError {
  override readonly name = "BudgetExceededError";
  readonly sessionId: string;
  constructor(sessionId: string, spent: string) {
    super(`Session ${sessionId} spent its budget: ${spent}`);
    this.sessionId = sessionId;
  }
}

/**
 * A `submit` with `whenBusy: "reject"`, or a `continue`, while a run is going, or after its answer while its `afterRun`
 * tasks run.
 */
export class SessionBusyError extends MotokoRuntimeError {
  override readonly name = "SessionBusyError";
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`Session ${sessionId} is busy`);
    this.sessionId = sessionId;
  }
}

/**
 * An `export` of an instance with a session that has work left, which a snapshot cannot carry: a run going on, an input
 * waiting, an ask's answer not delivered, or a compaction under way. `waiting` says which. Nothing is exported.
 */
export class SessionUnsettledError extends MotokoRuntimeError {
  override readonly name = "SessionUnsettledError";
  readonly sessionId: string;
  readonly waiting: string;
  constructor(sessionId: string, waiting: string) {
    super(`Session ${sessionId} has work left: ${waiting}`);
    this.sessionId = sessionId;
    this.waiting = waiting;
  }
}

/** A call's input the runtime refuses as it is, as a transport refuses one that does not parse. */
export class InvalidRequestError extends MotokoRuntimeError {
  override readonly name = "InvalidRequestError";
}

/** A decision for a call that is not waiting for one. */
export class ApprovalNotPendingError extends MotokoRuntimeError {
  override readonly name = "ApprovalNotPendingError";
  readonly toolCallId: string;
  constructor(toolCallId: string) {
    super(`Tool call ${toolCallId} is not waiting for an approval`);
    this.toolCallId = toolCallId;
  }
}

/** A reply to a call that waits for none, or with a token that is not the call's. The two are not told apart. */
export class ReplyNotPendingError extends MotokoRuntimeError {
  override readonly name = "ReplyNotPendingError";
  readonly toolCallId: string;
  constructor(toolCallId: string) {
    super(`Tool call ${toolCallId} is not waiting for this reply`);
    this.toolCallId = toolCallId;
  }
}

/**
 * The app's `modelsFor` threw or rejected for an instance, so a model request had no model access. The run it served
 * ends with this message. The cause is in `cause` and in the instance's reports.
 */
export class ModelsUnavailableError extends MotokoRuntimeError {
  override readonly name = "ModelsUnavailableError";
  readonly scope: StorageScope;
  constructor(scope: StorageScope, cause: unknown) {
    super(`No model access for agent instance ${scope.kind}/${scope.name}: the app could not resolve its models`, {
      cause,
    });
    this.scope = scope;
  }
}

/**
 * The app's `portsFor` threw or rejected for one tool call. The call ends with this message as its error result, which
 * the model reads. The cause is in `cause` and in the instance's reports.
 */
export class PortsUnavailableError extends MotokoRuntimeError {
  override readonly name = "PortsUnavailableError";
  readonly toolName: string;
  constructor(toolName: string, cause: unknown) {
    super(`Tool \`${toolName}\` could not run: the app could not provide what it needs for this call`, { cause });
    this.toolName = toolName;
  }
}

export class InvalidCursorError extends MotokoRuntimeError {
  override readonly name = "InvalidCursorError";
  readonly cursor: string;
  constructor(cursor: string) {
    super(`Not a cursor of this session's stream: ${cursor}`);
    this.cursor = cursor;
  }
}
