import type { AssistantMessage } from "@earendil-works/pi-ai";

import {
  addSpent,
  BudgetExceededError,
  DROPPED_ASK_ANSWER,
  mergedChange,
  nothingSpent,
  overBudget,
  sumSpent,
  totalsOf,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  RunAnswer,
  SessionInfo,
  Spent,
  StoredImage,
  StoredInputChange,
  SubmitResult,
} from "@chia1104/motoko-core";
import type { QueuedInput as ShownInput, RunStatus } from "@chia1104/motoko-wire";

import { answerOf, nextStep, startsRun } from "../log.ts";
import type { EndEntry, Entry, LoggedEntry, OpenCall, ResultEntry } from "../log.ts";
import type {
  CompactionState,
  PendingReply,
  QueuedInput,
  SessionCommit,
  SessionDoc,
  StoredSession,
  StoredSubmission,
} from "../store.ts";

/**
 * What a commit changes: the document as it becomes, the entries it appends to the log, and the child sessions it
 * makes as it lands, for the commit of a `delegate` entry.
 */
export interface Change {
  readonly doc: SessionDoc;
  readonly entries?: readonly Entry[];
  readonly children?: SessionCommit["children"];
}

/** What a call reads to build its change: the session as stored, and its whole log if the call asks for it. */
export interface Read {
  readonly stored: StoredSession;
  log(): Promise<LoggedEntry[]>;
}

/**
 * What a call builds from what it read: its result, and the change to commit, if it makes one. `restart` starts the
 * driver of an active session even when the commit did not make it active, for a call retried after its commit landed
 * and for a change that a sleeping step must see, such as an abort.
 */
export interface Built<T> {
  readonly result: T;
  readonly change?: Change;
  readonly restart?: boolean;
}

export type Build<T> = (read: Read) => Built<T> | Promise<Built<T>>;

export type Ending = Omit<EndEntry, "type" | "at">;

export type RunningCompaction = Extract<CompactionState, { status: "running" }>;

/** What the model reads as the result of a call that ended without a result of its own, by why it did. */
export const CALL_ENDED = {
  /** A call that must not run twice, and whose step was lost after it started. */
  interrupted:
    "The call was cut off before it returned, so it may or may not have taken effect. Check before calling it again.",
  stopped: "The run was stopped before this call ended.",
  timedOut: "The run reached its time limit before this call ended.",
  noReply: "No reply came in time.",
} as const;

export function ownSubmission(submissions: SessionDoc["submissions"], requestId: string): SubmitResult | undefined {
  if (!Object.hasOwn(submissions, requestId)) return undefined;
  const { submissionId, title } = submissions[requestId]!;
  return { submissionId, ...(title !== undefined && { title }) };
}

/** The document once a step is about to send a model request of the run. */
export const withRequest = (doc: SessionDoc): SessionDoc => ({
  ...doc,
  requesting: doc.requesting === undefined ? {} : { ...doc.requesting, shared: true },
});

/**
 * The document once a step that sent a model request is done with it, having no reply to commit. A shared mark stays,
 * for the other step's request.
 */
export function withoutRequest(doc: SessionDoc): SessionDoc {
  const { requesting, ...rest } = doc;
  return requesting?.shared === true ? doc : rest;
}

export const compacting = (doc: SessionDoc) => doc.compaction?.status === "running";

export function withCompaction(doc: SessionDoc, state: CompactionState | undefined): SessionDoc {
  const { compaction: _compaction, ...rest } = doc;
  return state === undefined ? rest : { ...rest, compaction: state };
}

export const infoOf = ({ id, doc }: StoredSession, status: RunStatus): SessionInfo => {
  const title = doc.title ?? doc.firstMessage;
  return {
    id,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...(title !== undefined && { title }),
    ...(doc.metadata !== undefined && { metadata: doc.metadata }),
    status,
  };
};

/**
 * A session's own status as its view folds its log: `running` while a run goes on, and `awaiting_approval` while a
 * call of the run's newest round was asked about and has neither a decision nor a result. `run` is the log from the
 * entry that started the run the document says goes on.
 */
export function statusOf(run: readonly LoggedEntry[]): RunStatus {
  const step = nextStep(run);
  if (step.kind === "idle") return "idle";
  const waiting = step.kind === "tools" && step.calls.some(({ asked, decision }) => asked && decision === undefined);
  return waiting ? "awaiting_approval" : "running";
}

/**
 * The document and the numbered entries a change commits on top of `before`. What the entries say of the run, the
 * model's context, the request, the retry and the submissions they place is kept in the document here, so no call keeps
 * it by hand.
 */
export function applied(before: SessionDoc, change: Change): { doc: SessionDoc; entries: LoggedEntry[] } {
  const entries = (change.entries ?? []).map((entry, index) => ({ seq: before.head + index + 1, entry }));
  const {
    run: _run,
    context: _context,
    abort: changedAbort,
    requesting: changedRequesting,
    retry: changedRetry,
    worked: changedWorked,
    ...doc
  } = change.doc;
  let run = before.run;
  let context = before.context;
  let abort = changedAbort;
  let requesting = changedRequesting;
  let retry = changedRetry;
  let worked = changedWorked;
  const placed = new Map<string, number>();
  for (const { seq, entry } of entries) {
    if (startsRun(entry)) run = seq;
    if (entry.type === "compaction") context = entry.firstKept;
    if (entry.type === "user" || entry.type === "continue") placed.set(entry.submissionId, seq);
    if (entry.type === "assistant" || entry.type === "end") retry = requesting = undefined;
    if (entry.type === "end") run = abort = worked = undefined;
  }
  // An input that leaves the queue without an entry was withdrawn, or dropped with an aborted run.
  const dropped = new Set(
    before.queue.flatMap(({ submissionId }) =>
      placed.has(submissionId) || doc.queue.some((input) => input.submissionId === submissionId) ? [] : [submissionId],
    ),
  );
  const replies = doc.replies?.map((pending) => {
    const seq = placed.get(pending.submissionId);
    return seq === undefined ? pending : { ...pending, placed: seq };
  });
  const submissions =
    placed.size === 0 && dropped.size === 0
      ? doc.submissions
      : Object.fromEntries(
          Object.entries(doc.submissions).map(([requestId, submitted]): [string, StoredSubmission] => {
            const seq = placed.get(submitted.submissionId);
            if (seq !== undefined) return [requestId, { ...submitted, placed: seq }];
            return [
              requestId,
              dropped.has(submitted.submissionId) ? { ...submitted, dropped: true as const } : submitted,
            ];
          }),
        );
  return {
    doc: {
      ...doc,
      submissions,
      ...(replies !== undefined && { replies }),
      head: before.head + entries.length,
      ...(run !== undefined && { run }),
      ...(context !== undefined && { context }),
      ...(abort !== undefined && { abort }),
      ...(requesting !== undefined && { requesting }),
      ...(retry !== undefined && { retry }),
      ...(worked !== undefined && { worked }),
    },
    entries,
  };
}

/**
 * The document with `ms` more of its run's time limit spent, and the usage of the model request whose response the
 * commit records, `message`, added to what the session spent.
 */
export function spend(doc: SessionDoc, ms: number, message?: AssistantMessage): SessionDoc {
  const worked = ms === 0 ? doc : { ...doc, worked: (doc.worked ?? 0) + ms };
  if (message === undefined) return worked;
  const model = `${message.provider}/${message.model}`;
  return { ...worked, spent: addSpent(doc.spent ?? nothingSpent(), totalsOf(message.usage), model) };
}

/** What a session spent, its child sessions' included, by the documents of its scope's sessions. */
export function familySpent(sessions: readonly StoredSession[], sessionId: string): Spent {
  const family = [sessionId];
  for (const id of family)
    for (const { id: child, doc } of sessions) if (doc.parent?.sessionId === id) family.push(child);
  return sumSpent(sessions.flatMap(({ id, doc }) => (family.includes(id) ? [doc.spent ?? nothingSpent()] : [])));
}

/**
 * How a run of a session that spent its budget ends before its first request, by the documents of its scope's
 * sessions: with the error `submit` refuses an input with. `undefined` while the session has budget left.
 */
export function budgetStop(doc: SessionDoc, sessions: readonly StoredSession[], sessionId: string): Ending | undefined {
  const spent = overBudget(doc.budget, familySpent(sessions, sessionId));
  if (spent === undefined) return undefined;
  return { reason: "error", code: "budget_exceeded", error: new BudgetExceededError(sessionId, spent).message };
}

export const timeLimit = (limit: number): Ending => ({ reason: "error", code: "time_limit", error: `${limit} ms` });

export function resultEntry(
  toolCallId: string,
  toolName: string,
  status: ResultEntry["status"],
  text: string,
  details?: ResultEntry["details"],
  images: readonly StoredImage[] = [],
): ResultEntry {
  return {
    type: "result",
    toolCallId,
    toolName,
    status,
    content: [{ type: "text", text }, ...images.map((image) => ({ type: "image" as const, ...image }))],
    ...(details !== undefined && { details }),
    at: Date.now(),
  };
}

/** The result of an open call that its run's end cut off, which the model reads as `text`. */
export const cutOffResult = ({ call }: OpenCall, text: string): ResultEntry =>
  resultEntry(call.id, call.name, "aborted", text);

/**
 * The inputs a run takes from the queue and what the queue keeps. At its start a run takes the first steer and the
 * first queued input, and at a later round only the first steer.
 */
export function takeInputs(
  queue: readonly QueuedInput[],
  at: "start" | "round",
): { entries: Entry[]; queue: QueuedInput[]; change?: StoredInputChange } {
  const steer = queue.findIndex((input) => input.whenBusy === "steer");
  const next = at === "start" ? queue.findIndex((input) => input.whenBusy === "queue") : -1;
  const taken = [steer, next].filter((index) => index !== -1).toSorted((a, b) => a - b);
  const entries = taken.map((index, order): Entry => {
    const input = queue[index]!;
    const joined = at === "round" ? "round" : order === 0 ? undefined : "start";
    return {
      type: "user",
      text: input.text,
      ...(input.images !== undefined && { images: input.images }),
      ...(input.context !== undefined && { context: input.context }),
      at: input.at,
      submissionId: input.submissionId,
      ...(joined !== undefined && { joined }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.details !== undefined && { details: input.details }),
      ...(input.requiresApproval !== undefined && { requiresApproval: input.requiresApproval }),
      ...(input.ask === true && { ask: true }),
    };
  });
  const change = mergedChange(taken.map((index) => queue[index]!.configure));
  return {
    entries,
    queue: queue.filter((_, index) => !taken.includes(index)),
    ...(change !== undefined && { change }),
  };
}

/** A field after a change: the one it names, none for `null`, or the one kept. */
export const pick = <T>(value: T | null | undefined, kept: T | undefined) =>
  value === null ? undefined : (value ?? kept);

/** The document with what an input's `configure` changes, as `configure` changes it. */
export function withChange(doc: SessionDoc, change: StoredInputChange | undefined): SessionDoc {
  if (change === undefined) return doc;
  const { thinkingLevel, maxTurns, maxToolCalls, maxRunCost, tools, ...rest } = doc;
  const next = {
    thinkingLevel: pick(change.thinkingLevel, thinkingLevel),
    maxTurns: pick(change.maxTurns, maxTurns),
    maxToolCalls: pick(change.maxToolCalls, maxToolCalls),
    maxRunCost: pick(change.maxRunCost, maxRunCost),
    tools: pick(change.tools, tools),
  };
  return {
    ...rest,
    ...(change.model !== undefined && { model: change.model }),
    ...(next.thinkingLevel !== undefined && { thinkingLevel: next.thinkingLevel }),
    ...(next.maxTurns !== undefined && { maxTurns: next.maxTurns }),
    ...(next.maxToolCalls !== undefined && { maxToolCalls: next.maxToolCalls }),
    ...(next.maxRunCost !== undefined && { maxRunCost: next.maxRunCost }),
    ...(next.tools !== undefined && { tools: next.tools }),
  };
}

/**
 * The first entry of what a session does now: the start of the run going on, or the input of an ask whose answer waits
 * to be delivered, whichever comes first. A step reads from it, and reads the model's context, from `doc.context`, only
 * to ask the model or compact. So no step reads the whole log of a session that compacted, and only a model request
 * reads further back than its run.
 */
export function stateStart(doc: SessionDoc): number {
  let first = doc.run ?? doc.head + 1;
  for (const pending of doc.replies ?? []) {
    if (pending.answer === undefined && pending.placed !== undefined) first = Math.min(first, pending.placed);
  }
  return first;
}

/** The ask whose answer is due for delivery now, or else when the next delivery is due, if any waits. */
export function nextReply(
  agent: AgentDefinition,
  doc: SessionDoc,
  log: readonly LoggedEntry[],
): { readonly pending: PendingReply; readonly answer: RunAnswer } | { readonly at: number } | undefined {
  let next: number | undefined;
  for (const pending of doc.replies ?? []) {
    const found: ReturnType<typeof answerOf> =
      pending.answer ?? answerOf(agent, log, pending.submissionId, "The asked agent");
    if (found === undefined) continue;
    const { data: _data, ...answer } = found;
    const at = pending.failed?.at ?? 0;
    if (at <= Date.now()) return { pending, answer };
    next = Math.min(next ?? at, at);
  }
  return next === undefined ? undefined : { at: next };
}

export const withReplies = (doc: SessionDoc, replies: readonly PendingReply[]): SessionDoc => {
  const { replies: _replies, ...rest } = doc;
  return replies.length === 0 ? rest : { ...rest, replies };
};

/** An input that waits, as a `queue` event shows it. */
export const shownInput = ({ submissionId, text, whenBusy, details }: QueuedInput): ShownInput => ({
  submissionId,
  text,
  whenBusy,
  ...(details !== undefined && { details }),
});

/** The document with its queue dropped. An ask dropped with it is answered with an error. */
export function withoutQueue(doc: SessionDoc): SessionDoc {
  const dropped = new Set(doc.queue.flatMap((input) => (input.ask === true ? [input.submissionId] : [])));
  const replies = (doc.replies ?? []).map((pending) =>
    dropped.has(pending.submissionId) ? { ...pending, answer: DROPPED_ASK_ANSWER } : pending,
  );
  return { ...withReplies(doc, replies), queue: [] };
}

/**
 * The change that ends the run, after the entries `before`. A run that is being aborted ends as aborted whatever it
 * ends for, and a run that ends done or aborted lets the next one start on the inputs that waited.
 */
export function ended(doc: SessionDoc, ending: Ending, before: readonly Entry[] = []): Change {
  if (doc.abort !== undefined && doc.abort === doc.run) ending = { reason: "aborted", code: "aborted" };
  const end: Entry = { type: "end", ...ending, at: Date.now() };
  if (ending.reason !== "done" && ending.reason !== "aborted") return { doc, entries: [...before, end] };
  const { entries, queue, change } = takeInputs(doc.queue, "start");
  return { doc: withChange({ ...doc, queue }, change), entries: [...before, end, ...entries] };
}
