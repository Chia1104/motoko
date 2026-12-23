import { contentText } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  defineEntry,
  InboxDoc,
  LiveDoc,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import type {
  ConversationView,
  EntryRecord,
  InboxState,
  LiveState,
  NestedToolSlot,
  RunFailure,
  TaskId,
  ToolSlot,
} from "@earendil-works/pi-durable";

import { historyEvents, storedImageOf } from "@chia1104/motoko-core";
import type {
  MotokoEvent,
  MotokoEventOf,
  CursorPosition,
  StoredImage,
  QueuedInput,
  RunEndReason,
  RunStatus,
  Usage,
} from "@chia1104/motoko-wire";

import { NO_DECISION_IN_TIME } from "./approvals.ts";
import type { Decisions, GateMemo } from "./approvals.ts";
import { shownDetails, startedCall } from "./calls.ts";
import type { Calls } from "./calls.ts";
import { historyOfRecord, HistoryRecord } from "./history.ts";
import { detailsOf, inputContent, isInput, joinsRun } from "./inputs.ts";

export interface ToolInfo {
  readonly label: string;
  readonly tier: string;
  readonly gated: boolean;
  /** It is the session's agent's `answer`, whose round, called alone, ends the run when its every call is `ok`. */
  readonly answer: boolean;
  readonly delegate: boolean;
}

export interface RunEnding {
  readonly reason: string;
  readonly detail?: string;
}

export interface Endings {
  readonly inputs: ReadonlyMap<number, RunEnding>;
  readonly continues: ReadonlyMap<number, RunEnding>;
}

export type Position = Pick<CursorPosition, "entry" | "run">;

export interface Transcribed {
  readonly event: MotokoEvent;
  readonly position: Position;
  /** The id of the committed entry whose reading emitted it. Absent for an event of the session's live state. */
  readonly from?: number;
}

export interface History {
  pages(min: number | undefined, max: number): AsyncIterable<readonly EntryRecord[]>;
  entry(id: number): Promise<EntryRecord | undefined>;
  runStart(at: number): Promise<number | undefined>;
  decisions(): Promise<Decisions>;
  gate(taskId: TaskId): Promise<GateMemo | undefined>;
  calls(): Promise<Calls>;
  endings(): Promise<Endings>;
  /** The error of the run a budget stopped, if it stopped the run that took one of `inputs`. */
  budgetStop(inputs: readonly number[]): Promise<string | undefined>;
}

/** What the gate memoized on each call it holds, by call id. */
type GateArgs = ReadonlyMap<string, GateMemo>;
const NO_GATE_ARGS: GateArgs = new Map();

type RunEnd = MotokoEventOf<"run:end">;
type Compaction = MotokoEventOf<"compaction:start" | "compaction:end">;
type Wrapup = MotokoEventOf<"wrapup:start" | "wrapup:end">;
type Batch = { event: MotokoEvent; run: CursorPosition["run"] }[];
type Block = AssistantMessage["content"][number];

const clip = (text: string, max = 500) => (text.length > max ? `${text.slice(0, max)}…` : text);

export function replyText(content: readonly Block[]) {
  let text = "";
  let thinking = "";
  for (const part of content) {
    if (part.type === "text") text += part.text;
    else if (part.type === "thinking") thinking += part.thinking;
  }
  return { text, thinking };
}

function usageOf(message: AssistantMessage): Usage | undefined {
  const { usage } = message;
  if (usage === undefined) return undefined;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.cost?.total !== undefined && { cost: usage.cost.total }),
  };
}

/**
 * pi-ai stores no code on a failed reply, only its text, and this text is the only trace that the request found no
 * credential for its provider (`Models.applyAuth`).
 */
const modelErrorCode = (error: string | undefined) =>
  error?.startsWith("Provider is not configured: ") === true ? "no_credentials" : "model_error";

function runEndOf(message: AssistantMessage): RunEnd | undefined {
  switch (message.stopReason) {
    case "toolUse":
    case "pending":
    case "deferred":
      return undefined;
    case "error":
      return {
        type: "run:end",
        reason: "error",
        code: modelErrorCode(message.errorMessage),
        ...(message.errorMessage !== undefined && { error: clip(message.errorMessage) }),
      };
    case "aborted":
      return { type: "run:end", reason: "aborted", code: "aborted" };
    default:
      return { type: "run:end", reason: "done" };
  }
}

/** The `run:end` of a run that ended without an answer. */
export function failureOf({ reason, detail }: RunEnding): RunEnd & { readonly reason: Exclude<RunEndReason, "done"> } {
  const extra = detail === undefined ? {} : { error: clip(detail) };
  switch (reason) {
    case "aborted":
    case "reset":
      return { type: "run:end", reason: "aborted", code: reason, ...extra };
    case "interrupted":
    case "restart_limit":
      return { type: "run:end", reason: "interrupted", code: reason, ...extra };
    case "model_error":
      return { type: "run:end", reason: "error", code: modelErrorCode(detail), ...extra };
    default:
      return { type: "run:end", reason: "error", code: reason, ...extra };
  }
}

/**
 * pi-durable ends a run that a budget stopped before its first request as aborted, since the stop aborts the session.
 * It ends as `budget_exceeded`, with the error `submit` refuses an input with.
 */
export const stoppedOr = (ending: RunEnding, stop: string | undefined): RunEnding =>
  stop !== undefined && ending.reason === "aborted" ? { reason: "budget_exceeded", detail: stop } : ending;

/** pi-durable keeps `compactionFailure` until a compaction succeeds. */
function compactionOf(live: LiveState | undefined): Compaction {
  const running = live?.compactions?.[0];
  if (running !== undefined) return { type: "compaction:start", reason: running.trigger };
  const failure = live?.compactionFailure;
  return failure === undefined ? { type: "compaction:end" } : { type: "compaction:end", error: clip(failure.error) };
}

/**
 * Whether the run answered and its tasks go on: pi-durable keeps `run.afterRun` from the commit that stores the answer
 * until the run's `afterRun` tasks end, and `run.yield` until the `onYield` tasks that decide whether the answer stands
 * end. The session takes no new input meanwhile.
 */
const wrappingUp = (live: LiveState | undefined): boolean =>
  live?.run?.afterRun !== undefined || live?.run?.yield !== undefined;

const wrapupOf = (live: LiveState | undefined): Wrapup => ({
  type: wrappingUp(live) ? "wrapup:start" : "wrapup:end",
});

const UNFINISHED = new Set(["aborted", "abandoned", "interrupted"]);

function toolEndOf(entry: EntryRecord, message: ToolResultMessage, details: unknown): MotokoEventOf<"tool:end"> {
  const diagnostics = ToolResultEntry.is(entry) ? entry.data.diagnostics : [];
  const unfinished = diagnostics.some((diagnostic) => UNFINISHED.has(diagnostic.code ?? ""));
  const status = unfinished ? "aborted" : message.isError ? "error" : "ok";
  return {
    type: "tool:end",
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    status,
    ...(status === "error" && { error: clip(contentText(message.content, "\n")) }),
    ...(details !== undefined && { details }),
  };
}

// pi-durable wraps a summary in a note for the model; the thread shows what is inside.
const SUMMARY = /<summary>\n([\s\S]*)\n<\/summary>/;

// SAFETY: a view keys each built-in document by its kind, so this holds `pi.live`.
export const liveOf = (view: ConversationView) => view.docs[LiveDoc.definition.kind] as LiveState | undefined;

// SAFETY: a view keys each built-in document by its kind, so this holds `pi.inbox`.
export const inboxOf = (view: ConversationView) => view.docs[InboxDoc.definition.kind] as InboxState | undefined;

function queuedOf(view: ConversationView | undefined): QueuedInput[] {
  const items = view === undefined ? [] : (inboxOf(view)?.items ?? []);
  return items.flatMap((item) => {
    if (item.mode === "write") return [];
    const details = detailsOf(item.entry?.data);
    return [
      {
        submissionId: String(item.id),
        // SAFETY: an inbox item holds its input's content as JSON, which is what a user message's content holds.
        text: contentText(inputContent(item.entry?.data, item.content as UserMessage["content"]), "\n"),
        whenBusy: item.mode === "steer" ? ("steer" as const) : ("queue" as const),
        ...(details !== undefined && { details }),
      },
    ];
  });
}

const newestOf = (view: ConversationView): number => view.entries.at(-1)?.id ?? view.before ?? 0;

export const answering = (live: LiveState | undefined) =>
  live?.run !== undefined && !wrappingUp(live) ? live.run.inputs[0] : undefined;

const sleeps = (live: LiveState | undefined) =>
  [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].some((slot) => slot.status === "sleeping");

const underWay = (live: LiveState | undefined) =>
  sleeps(live) || live?.tools?.some((slot) => slot.status === "running") === true;

const atGate = (slot: ToolSlot | NestedToolSlot, calls: Calls) =>
  slot.status === "sleeping" && startedCall(calls, slot.callId, slot.taskId) === undefined;

interface Asking {
  readonly name: string;
  readonly args: unknown;
  readonly parent?: string;
}

function nestedOf(live: LiveState | undefined): { slot: NestedToolSlot; call: Asking & { parent: string } }[] {
  const under = new Map<string, string>();
  return (live?.nestedTools ?? []).map((slot) => {
    const parent = under.get(slot.parentCallId) ?? slot.parentCallId;
    under.set(slot.callId, parent);
    return { slot, call: { name: slot.name, args: slot.arguments, parent } };
  });
}

interface Answer {
  readonly approved: boolean;
  readonly comment?: string;
  readonly auto?: true;
}

const lapsed = (slot: NestedToolSlot): Answer | undefined =>
  slot.summary?.error === NO_DECISION_IN_TIME ? { approved: false, comment: NO_DECISION_IN_TIME } : undefined;

function awaitedReply(slot: ToolSlot, calls: Calls) {
  const record = startedCall(calls, slot.callId, slot.taskId);
  return slot.status === "sleeping" && record?.kind === "reply" && record.repliedAt === undefined ? record : undefined;
}

const deferred = (slot: ToolSlot, calls: Calls) => startedCall(calls, slot.callId, slot.taskId)?.kind === "reply";

/** The images of a user message's content, as the wire carries them: by reference when the image store keeps them. */
function imagesOf(content: UserMessage["content"]): StoredImage[] {
  if (typeof content === "string") return [];
  return content.flatMap((part) => (part.type === "image" ? [storedImageOf(part)] : []));
}

/**
 * pi-durable's continue places no entry, so without this marker history could not tell where the failed run it carries
 * on ended and its own run began. It keeps the rule `continue` took, for the history, while the session's record keeps
 * it for the run with the tiers the continue carried on.
 */
export const ContinueEntry = defineEntry<{ submissionId: number; requiresApproval?: { add: string[] } }>(
  "motoko.continue",
);

/**
 * The answer of a round of the agent's `answer`, as a reply, placed after a `continue` that finds the context ending in
 * one. pi-durable owes an answer to a context ending in tool results, so without it the continue would ask the model
 * again. It shows no event.
 */
export const AnsweredEntry = defineEntry<never>("motoko.answered");

export const mayStartRun = (entry: EntryRecord) => isInput(entry) || ContinueEntry.is(entry);

const sameFailure = (a: RunFailure | undefined, b: RunFailure | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.taskId === b.taskId && a.reason === b.reason);

interface Streaming {
  readonly id: string;
  readonly run: number | undefined;
  readonly attempt: number;
  text: string;
  thinking: string;
  readonly drafted: Set<string>;
}

type Held<K> = { readonly known: true; readonly key: K } | { readonly known: false };
const UNKNOWN_HELD: Held<never> = { known: false };
const held = <K>(key: K): Held<K> => ({ known: true, key });
const holds = <K>(state: Held<K>, key: K): boolean => state.known && state.key === key;

const EMPTY_QUEUE = "[]";
const NO_COMPACTION = JSON.stringify({ type: "compaction:end" } satisfies Compaction);
const NO_WRAPUP = JSON.stringify({ type: "wrapup:end" } satisfies Wrapup);

type CommitEnd = { readonly ended: false } | { readonly ended: true; readonly failure: RunEnd | undefined };
const NOT_ENDED: CommitEnd = { ended: false };

export class Transcriber {
  readonly #history: History;
  readonly #info: (toolName: string) => ToolInfo;
  #out: Transcribed[] | undefined;
  #entry = 0;
  #batch: Batch | undefined;
  #open = new Map<string, { name: string; args: unknown }>();
  #asked = new Set<string>();
  #resolved = new Set<string>();
  #awaiting = new Set<string>();
  #inRun = false;
  #runEntry: number | undefined;
  #runContinue: number | undefined;
  #pending: RunEnd | undefined;
  /** The calls of a round of the agent's `answer` alone that have yet to end. */
  #answering: Set<string> | undefined;
  #streaming: Streaming | undefined;
  #retry: Held<string | undefined> = held(undefined);
  #endings: Endings | undefined;
  #last: EntryRecord | undefined;
  #reply: EntryRecord | undefined;
  #steered = false;
  #over: CommitEnd = NOT_ENDED;
  #queue: Held<string> = held(EMPTY_QUEUE);
  #compaction: Held<string> = held(NO_COMPACTION);
  #wrapup: Held<string> = held(NO_WRAPUP);
  /**
   * The calls the transcribed events ask about and have yet to resolve, as `applyEvent` folds a view's
   * `pendingApprovals`, each with the call of the round that made it, for a nested call.
   */
  readonly #undecided = new Map<string, string | undefined>();

  constructor(history: History, info: (toolName: string) => ToolInfo) {
    this.#history = history;
    this.#info = info;
  }

  get position(): Position {
    const run = this.#run();
    return { entry: this.#entry, ...(run !== undefined && { run }) };
  }

  /** The session's status as a view folds the events transcribed so far, also the ones `start` read without a reader. */
  get status(): RunStatus {
    if (!this.#inRun) return "idle";
    return this.#undecided.size > 0 ? "awaiting_approval" : "running";
  }

  async start(view: ConversationView): Promise<void> {
    const live = liveOf(view);
    const newest = newestOf(view);
    if (answering(live) !== undefined) {
      await this.#rebuild("*", newest);
      const calls = await this.#callsFor(live, underWay);
      this.#resync(live, await this.#history.decisions(), calls, await this.#gateArgsFor(live, calls), undefined);
    }
    this.#at(newest);
    this.#queueState(view);
    this.#compactionState(live);
    this.#wrapupState(live);
  }

  async restore({ entry, run }: Position): Promise<boolean> {
    if (entry > 0 && (await this.#history.entry(entry)) === undefined) return false;
    this.#queue = UNKNOWN_HELD;
    this.#compaction = UNKNOWN_HELD;
    this.#wrapup = UNKNOWN_HELD;
    if (run === undefined || (run !== "*" && run > entry)) {
      this.#at(entry);
      if (run !== undefined) this.#assume(run);
      return true;
    }
    if (run !== "*") {
      const first = await this.#history.entry(run);
      if (first === undefined || !mayStartRun(first)) return false;
    }
    await this.#rebuild(run, entry);
    this.#assume(run);
    return true;
  }

  standing(view: ConversationView | undefined): readonly Transcribed[] {
    return this.#collect(() => {
      this.#queueState(view);
      this.#compactionState(view === undefined ? undefined : liveOf(view));
    });
  }

  async *replay(to: number): AsyncGenerator<readonly Transcribed[], void, undefined> {
    const [decisions, endings] = await Promise.all([this.#history.decisions(), this.#history.endings()]);
    for await (const page of this.#history.pages(this.#entry + 1, to)) {
      yield this.#collect(() => this.#entries(page, decisions, endings));
    }
  }

  async catchUp(to: number, view: ConversationView | undefined): Promise<readonly Transcribed[]> {
    const live = view === undefined ? undefined : liveOf(view);
    const decisions = await this.#history.decisions();
    const calls = await this.#callsFor(live, underWay);
    const gateArgs = await this.#gateArgsFor(live, calls);
    const rest = to > this.#entry ? await this.#range(this.#entry + 1, to) : [];
    const endings = rest.some(mayStartRun) ? await this.#history.endings() : undefined;
    const failure =
      answering(live) === undefined && live?.runFailure !== undefined
        ? await this.#failureOf(live.runFailure)
        : undefined;
    return this.#collect(() => {
      this.#entries(rest, decisions, endings);
      this.#at(to);
      this.#aroundRunEnd(live, () => {
        this.#resync(live, decisions, calls, gateArgs, failure);
        this.#queueState(view);
      });
    });
  }

  async commit(was: ConversationView, next: ConversationView): Promise<readonly Transcribed[]> {
    let entries = next.entries.filter((entry) => entry.id > this.#entry);
    if (next.before !== undefined && next.before > this.#entry) {
      // The window moved past entries not read yet, because a commit appended more entries than the window holds.
      entries = [...(await this.#range(this.#entry + 1, next.before)), ...entries];
    }
    const before = liveOf(was);
    const now = liveOf(next);
    const calls = await this.#callsFor(now);
    const gateArgs = await this.#gateArgsFor(now, calls);
    const someWaitingCallDecided = this.#waiting(now, calls).length > gateArgs.size;
    const decisions =
      someWaitingCallDecided || this.#needsDecisions(before, now, entries, calls)
        ? await this.#history.decisions()
        : {};
    const failure =
      now?.runFailure && !sameFailure(now.runFailure, before?.runFailure)
        ? await this.#failureOf(now.runFailure)
        : undefined;
    return this.#collect(() => {
      const unstarted = () => answering(now) !== undefined && !this.#inRun;
      if (unstarted() && !entries.some(mayStartRun)) this.#startRun(undefined);
      const ended = answering(before) !== undefined && answering(before) !== answering(now);
      this.#over = ended ? { ended: true, failure } : NOT_ENDED;
      try {
        this.#entries(entries, decisions);
      } finally {
        this.#over = NOT_ENDED;
      }
      if (unstarted()) this.#startRun(undefined);
      this.#retryState(now);
      if (answering(now) !== undefined) this.#stream(now);
      this.#slots(before?.tools, now?.tools, decisions, calls, gateArgs);
      this.#nested(now, decisions, calls, gateArgs);
      this.#queueState(next);
      this.#aroundRunEnd(now, () => {
        if (answering(now) === undefined && this.#inRun) this.#endRun(decisions, failure);
      });
      this.#at(newestOf(next));
    });
  }

  /** The `run:end` of the run `pi.live` says ended without an answer. */
  async #failureOf(failure: RunFailure): Promise<RunEnd> {
    const stop = failure.reason === "aborted" ? await this.#history.budgetStop(failure.inputs) : undefined;
    return failureOf(stoppedOr(failure, stop));
  }

  async #callsFor(live: LiveState | undefined, needed = sleeps): Promise<Calls> {
    return needed(live) ? this.#history.calls() : {};
  }

  #waiting(live: LiveState | undefined, calls: Calls): (ToolSlot | NestedToolSlot)[] {
    return [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].filter(
      (slot) => atGate(slot, calls) && !this.#asked.has(slot.callId),
    );
  }

  async #gateArgsFor(live: LiveState | undefined, calls: Calls): Promise<GateArgs> {
    const waiting = this.#waiting(live, calls);
    if (waiting.length === 0) return NO_GATE_ARGS;
    const read = await Promise.all(
      waiting.map(async ({ callId, taskId }) => {
        const gate = taskId === undefined ? undefined : await this.#history.gate(taskId);
        return gate === undefined ? [] : [[callId, gate] as const];
      }),
    );
    return new Map(read.flat());
  }

  #run(): CursorPosition["run"] {
    return this.#inRun ? (this.#runEntry ?? "*") : undefined;
  }

  #at(entry: number) {
    this.#entry = Math.max(this.#entry, entry);
  }

  #assume(run: number | "*") {
    this.#inRun = true;
    this.#runEntry = run === "*" ? undefined : run;
    this.#retry = UNKNOWN_HELD;
  }

  async #rebuild(run: number | "*", entry: number) {
    const start = run === "*" ? await this.#history.runStart(entry) : run;
    this.#entries(await this.#range(start, entry), {});
    this.#at(entry);
  }

  async #range(min: number | undefined, max: number): Promise<EntryRecord[]> {
    const entries: EntryRecord[] = [];
    for await (const page of this.#history.pages(min, max)) entries.push(...page);
    return entries;
  }

  #collect(read: () => void): Transcribed[] {
    const out: Transcribed[] = [];
    this.#out = out;
    try {
      read();
    } finally {
      this.#out = undefined;
    }
    return out;
  }

  #emit(event: MotokoEvent) {
    this.#fold(event);
    if (this.#batch) this.#batch.push({ event, run: this.#run() });
    else this.#out?.push({ event, position: this.position });
  }

  #fold(event: MotokoEvent) {
    switch (event.type) {
      case "approval:request":
        this.#undecided.set(event.toolCallId, event.parentToolCallId);
        return;
      case "approval:resolved":
        this.#undecided.delete(event.toolCallId);
        return;
      case "tool:end":
        for (const [toolCallId, parent] of this.#undecided) {
          if (toolCallId === event.toolCallId || parent === event.toolCallId) this.#undecided.delete(toolCallId);
        }
        return;
      case "run:end":
        this.#undecided.clear();
        return;
      default:
    }
  }

  #entries(entries: readonly EntryRecord[], decisions: Decisions, endings?: Endings) {
    this.#endings = endings;
    for (const entry of entries) {
      if (entry.id <= this.#entry) continue;
      const batch: Batch = [];
      this.#batch = batch;
      const before = this.#entry;
      try {
        this.#read(entry, decisions);
      } finally {
        this.#batch = undefined;
      }
      this.#entry = entry.id;
      this.#last = entry;
      batch.forEach(({ event, run }, index) => {
        const at = index === batch.length - 1 ? entry.id : before;
        this.#out?.push({ event, position: { entry: at, ...(run !== undefined && { run }) }, from: entry.id });
      });
    }
  }

  #resync(
    live: LiveState | undefined,
    decisions: Decisions,
    calls: Calls,
    gateArgs: GateArgs,
    failure: RunEnd | undefined,
  ) {
    if (answering(live) === undefined) {
      this.#endRun(decisions, failure);
      return;
    }
    if (!this.#inRun) this.#startRun(undefined);
    for (const slot of live?.tools ?? []) {
      if (!this.#open.has(slot.callId)) continue;
      if (atGate(slot, calls)) {
        this.#ask(slot.callId, this.#open.get(slot.callId), decisions, gateArgs);
        continue;
      }
      this.#decision(slot.callId, decisions);
      if (slot.status === "running" || slot.status === "sleeping") this.#progress(slot, undefined);
      this.#replyWait(slot, calls, true);
    }
    this.#nested(live, decisions, calls, gateArgs);
    this.#retryState(live);
    this.#stream(live);
  }

  #needsDecisions(
    was: LiveState | undefined,
    now: LiveState | undefined,
    entries: readonly EntryRecord[],
    calls: Calls,
  ): boolean {
    const undecided = (callId: string, call = this.#open.get(callId)) => {
      if (call === undefined || this.#resolved.has(callId)) return false;
      return this.#asked.has(callId) || this.#info(call.name).gated;
    };
    const closing =
      answering(now) === undefined || entries.some((entry) => AssistantEntry.is(entry) || mayStartRun(entry));
    if (closing && [...this.#open.keys()].some((callId) => undecided(callId))) return true;
    for (const entry of entries) {
      const [message] = entry.model ?? [];
      if (message?.role === "toolResult" && undecided(message.toolCallId)) return true;
    }
    for (const slot of was?.tools ?? []) {
      if (slot.status !== "sleeping" || !undecided(slot.callId)) continue;
      const next = now?.tools?.find((candidate) => candidate.callId === slot.callId);
      if (next === undefined || !atGate(next, calls)) return true;
    }
    const before = new Map((was?.nestedTools ?? []).map((slot) => [slot.callId, slot.status]));
    for (const { slot, call } of nestedOf(now)) {
      if (!this.#open.has(call.parent) || slot.status === "pending" || atGate(slot, calls)) continue;
      if (before.get(slot.callId) !== slot.status && undecided(slot.callId, call)) return true;
    }
    return false;
  }

  #startRun(runEntry: number | undefined) {
    this.#wrapupState(undefined);
    this.#inRun = true;
    this.#runEntry = runEntry;
    this.#runContinue = undefined;
    this.#pending = undefined;
    this.#answering = undefined;
    this.#asked.clear();
    this.#resolved.clear();
    this.#awaiting.clear();
    this.#emit({ type: "run:start" });
  }

  #endRun(decisions: Decisions, failure?: RunEnd) {
    this.#closeOpen(decisions);
    if (!holds(this.#retry, undefined)) {
      this.#retry = held(undefined);
      this.#emit({ type: "retry:end" });
    }
    const end = this.#inRun ? (failure ?? this.#pending ?? { type: "run:end", reason: "interrupted" }) : undefined;
    this.#inRun = false;
    this.#runEntry = undefined;
    this.#runContinue = undefined;
    this.#pending = undefined;
    this.#answering = undefined;
    this.#streaming = undefined;
    this.#asked.clear();
    this.#resolved.clear();
    this.#awaiting.clear();
    if (end) this.#emit(end);
  }

  #closeOpen(decisions: Decisions) {
    for (const [toolCallId, { name }] of this.#open) {
      this.#decision(toolCallId, decisions);
      this.#emit({ type: "tool:end", toolCallId, toolName: name, status: "aborted" });
    }
    this.#open.clear();
    this.#awaiting.clear();
  }

  #decision(
    toolCallId: string,
    decisions: Decisions,
    call = this.#open.get(toolCallId),
    decision: Answer | undefined = decisions[toolCallId],
  ) {
    if (decision === undefined || this.#resolved.has(toolCallId)) return;
    // The app's `autoApprove` decided the call before any operator was asked, so no question comes before it.
    if (decision.auto !== true) this.#ask(toolCallId, call, decisions);
    this.#resolved.add(toolCallId);
    this.#emit({
      type: "approval:resolved",
      toolCallId,
      approved: decision.approved,
      ...(decision.comment !== undefined && { comment: decision.comment }),
      ...(decision.auto === true && { auto: true as const }),
    });
  }

  #ask(toolCallId: string, call: Asking | undefined, decisions: Decisions, gateArgs = NO_GATE_ARGS) {
    if (call === undefined || this.#asked.has(toolCallId) || this.#resolved.has(toolCallId)) return;
    if (gateArgs.get(toolCallId)?.held === true) return;
    this.#asked.add(toolCallId);
    this.#emit({
      type: "approval:request",
      toolCallId,
      toolName: call.name,
      tier: this.#info(call.name).tier,
      args: decisions[toolCallId]?.args ?? gateArgs.get(toolCallId)?.args ?? call.args,
      ...(call.parent !== undefined && { parentToolCallId: call.parent }),
    });
  }

  #read(entry: EntryRecord, decisions: Decisions) {
    if (HistoryRecord.is(entry)) {
      for (const event of historyEvents(historyOfRecord(entry), String(entry.id), this.#info)) this.#emit(event);
      return;
    }
    const [message] = entry.model ?? [];
    const resumed = this.#inRun && this.#runEntry === entry.id;

    if (ContinueEntry.is(entry)) {
      if (!resumed) this.#nextRun(entry, decisions);
      this.#runContinue = entry.data.submissionId;
      return;
    }

    if (isInput(entry) && message?.role === "user") {
      const joined =
        resumed || !this.#inRun || this.#runOver(entry) ? undefined : joinsRun(entry, this.#last, this.#reply);
      if (!resumed && joined === undefined) this.#nextRun(entry, decisions);
      this.#steered = joined === "steer" || (joined === "with" && this.#steered);
      const user: UserMessage = message;
      const own = inputContent(entry.data, user.content);
      const images = imagesOf(own);
      const details = detailsOf(entry.data);
      this.#emit({
        type: "user",
        messageId: String(entry.id),
        text: contentText(own, "\n"),
        ...(images.length > 0 && { images }),
        ...(details !== undefined && { details }),
        at: user.timestamp,
        ...(this.#steered && { steer: true as const }),
      });
      return;
    }

    if (AssistantEntry.is(entry) && message?.role === "assistant") {
      this.#reply = entry;
      const reply: AssistantMessage = message;
      this.#closeOpen(decisions);
      const { text, thinking } = replyText(reply.content);
      this.#emit({
        type: "assistant:end",
        messageId: String(entry.id),
        text,
        ...(thinking.length > 0 && { thinking }),
        stopReason: reply.stopReason,
        ...(reply.errorMessage !== undefined && { error: clip(reply.errorMessage) }),
        ...(usageOf(reply) !== undefined && { usage: usageOf(reply) }),
        at: reply.timestamp,
      });
      this.#streaming = undefined;
      const calls = reply.content.flatMap((part) => (part.type === "toolCall" ? [part] : []));
      this.#answering =
        calls.length > 0 && calls.every((call) => this.#info(call.name).answer)
          ? new Set(calls.map((call) => call.id))
          : undefined;
      if (reply.stopReason === "toolUse") {
        for (const part of reply.content) {
          if (part.type !== "toolCall") continue;
          const info = this.#info(part.name);
          this.#open.set(part.id, { name: part.name, args: part.arguments });
          this.#emit({
            type: "tool:start",
            toolCallId: part.id,
            toolName: part.name,
            label: info.label,
            tier: info.tier,
            args: part.arguments,
          });
        }
      }
      this.#pending = runEndOf(reply);
      if (this.#pending?.reason === "done") this.#endRun(decisions);
      return;
    }

    if (ToolResultEntry.is(entry) && message?.role === "toolResult") {
      const result: ToolResultMessage = message;
      if (this.#open.has(result.toolCallId)) this.#decision(result.toolCallId, decisions);
      const { children, details } = shownDetails(result.details, this.#info(result.toolName).delegate);
      const end = toolEndOf(entry, result, details);
      if (end.status === "aborted") this.#pending = { type: "run:end", reason: "aborted", code: "aborted" };
      this.#open.delete(result.toolCallId);
      this.#awaiting.delete(result.toolCallId);
      // A reader that comes after the call ended learns its child sessions here, as a history's `delegate` entry shows
      // them.
      if (children !== undefined) this.#emit({ type: "tool:update", toolCallId: result.toolCallId, children });
      this.#emit(end);
      // pi-durable ends a run whose round's every call asks it to, which only the agent's `answer` does when `ok`. The
      // run then ends where a run without a final reply ends, so a resumed stream ends it in the same place.
      if (this.#answering?.delete(result.toolCallId) === true) {
        if (end.status !== "ok") this.#answering = undefined;
        else if (this.#answering.size === 0) this.#pending = { type: "run:end", reason: "done" };
      }
      return;
    }

    if (CompactionEntry.is(entry) && message?.role === "user") {
      const text = contentText(message.content, "\n");
      this.#emit({
        type: "session:compacted",
        messageId: String(entry.id),
        summary: SUMMARY.exec(text)?.[1] ?? text,
        at: message.timestamp,
      });
    }
  }

  #nextRun(entry: EntryRecord, decisions: Decisions) {
    const ending = this.#ending();
    const failure = this.#over.ended ? this.#over.failure : undefined;
    this.#endRun(decisions, failure ?? (ending && failureOf(ending)));
    this.#over = NOT_ENDED;
    this.#startRun(entry.id);
  }

  #ending(): RunEnding | undefined {
    if (this.#runContinue !== undefined) return this.#endings?.continues.get(this.#runContinue);
    return this.#runEntry === undefined ? undefined : this.#endings?.inputs.get(this.#runEntry);
  }

  #runOver(entry: EntryRecord): boolean {
    if (this.#over.ended) return true;
    const ending = this.#ending();
    if (ending === undefined) return false;
    const own = this.#endings?.inputs.get(entry.id);
    return own?.reason !== ending.reason || own.detail !== ending.detail;
  }

  #queueState(view: ConversationView | undefined) {
    const items = queuedOf(view);
    const key = JSON.stringify(items);
    if (holds(this.#queue, key)) return;
    this.#queue = held(key);
    this.#emit({ type: "queue", items });
  }

  #slots(
    was: readonly ToolSlot[] | undefined,
    now: readonly ToolSlot[] | undefined,
    decisions: Decisions,
    calls: Calls,
    gateArgs: GateArgs,
  ) {
    const before = new Map((was ?? []).map((slot) => [slot.callId, slot]));
    for (const slot of now ?? []) {
      if (!this.#open.has(slot.callId)) continue;
      const previous = before.get(slot.callId);
      if (atGate(slot, calls)) {
        this.#ask(slot.callId, this.#open.get(slot.callId), decisions, gateArgs);
        continue;
      }
      if (previous?.status === "sleeping") this.#decision(slot.callId, decisions);
      if (slot.status === "running" || slot.status === "sleeping") this.#progress(slot, previous);
      this.#replyWait(slot, calls);
    }
  }

  #nested(live: LiveState | undefined, decisions: Decisions, calls: Calls, gateArgs: GateArgs) {
    for (const { slot, call } of nestedOf(live)) {
      if (!this.#open.has(call.parent)) continue;
      if (atGate(slot, calls)) this.#ask(slot.callId, call, decisions, gateArgs);
      else if (slot.status !== "pending") {
        this.#decision(slot.callId, decisions, call, decisions[slot.callId] ?? lapsed(slot));
      }
    }
  }

  #replyWait(slot: ToolSlot, calls: Calls, resync = false) {
    const awaited = awaitedReply(slot, calls);
    const toolCallId = slot.callId;
    if (awaited !== undefined && !this.#awaiting.has(toolCallId)) {
      this.#awaiting.add(toolCallId);
      this.#emit({ type: "reply:wait", toolCallId, until: awaited.until });
    } else if (awaited === undefined && (this.#awaiting.delete(toolCallId) || (resync && deferred(slot, calls)))) {
      this.#emit({ type: "tool:update", toolCallId });
    }
  }

  #progress(slot: ToolSlot, previous: ToolSlot | undefined) {
    const output = slot.output !== previous?.output ? slot.output : undefined;
    const shown =
      slot.details === previous?.details
        ? {}
        : shownDetails(slot.details, this.#info(this.#open.get(slot.callId)?.name ?? "").delegate);
    if (output === undefined && shown.children === undefined && shown.details === undefined) return;
    this.#emit({
      type: "tool:update",
      toolCallId: slot.callId,
      ...(output !== undefined && { output }),
      ...shown,
    });
  }

  #aroundRunEnd(live: LiveState | undefined, mayEndRun: () => void) {
    this.#compactionState(live);
    mayEndRun();
    this.#wrapupState(live);
  }

  #compactionState(live: LiveState | undefined) {
    const event = compactionOf(live);
    const key = JSON.stringify(event);
    if (holds(this.#compaction, key)) return;
    this.#compaction = held(key);
    this.#emit(event);
  }

  #wrapupState(live: LiveState | undefined) {
    const event = wrapupOf(live);
    const key = JSON.stringify(event);
    if (holds(this.#wrapup, key)) return;
    this.#wrapup = held(key);
    this.#emit(event);
  }

  #retryState(live: LiveState | undefined) {
    const retry = answering(live) === undefined ? undefined : live?.generation?.retry;
    const key = retry && `${retry.at}:${retry.error}`;
    if (holds(this.#retry, key)) return;
    this.#retry = held(key);
    if (retry) this.#emit({ type: "retry:wait", error: clip(retry.error), at: retry.at });
    else this.#emit({ type: "retry:end" });
  }

  #stream(live: LiveState | undefined) {
    const generation = live?.generation;
    const partial = generation?.message as AssistantMessage | undefined;
    if (generation === undefined || partial === undefined) return;
    const { text, thinking } = replyText(partial.content);
    const run = live?.run?.taskId as number | undefined;
    let streaming = this.#streaming;
    if (
      streaming === undefined ||
      streaming.run !== run ||
      streaming.attempt !== generation.attempt ||
      !text.startsWith(streaming.text) ||
      !thinking.startsWith(streaming.thinking)
    ) {
      streaming = {
        id: `stream:${run ?? 0}:${generation.attempt}`,
        run,
        attempt: generation.attempt,
        text: "",
        thinking: "",
        drafted: new Set(),
      };
      this.#streaming = streaming;
      this.#emit({ type: "assistant:start", messageId: streaming.id });
    }
    if (thinking.length > streaming.thinking.length) {
      this.#emit({
        type: "assistant:delta",
        messageId: streaming.id,
        channel: "thinking",
        delta: thinking.slice(streaming.thinking.length),
      });
      streaming.thinking = thinking;
    }
    if (text.length > streaming.text.length) {
      this.#emit({
        type: "assistant:delta",
        messageId: streaming.id,
        channel: "text",
        delta: text.slice(streaming.text.length),
      });
      streaming.text = text;
    }
    for (const part of partial.content) {
      if (part.type !== "toolCall" || !part.id || !part.name || streaming.drafted.has(part.id)) continue;
      streaming.drafted.add(part.id);
      this.#emit({ type: "tool:draft", toolCallId: part.id, toolName: part.name });
    }
  }
}
