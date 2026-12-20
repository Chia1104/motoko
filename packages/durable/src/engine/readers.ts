import {
  InstanceClosedError,
  InvalidCursorError,
  InvalidRequestError,
  replyAnswer,
  SessionNotFoundError,
  untilAborted,
} from "@chia1104/motoko-core";
import type { AgentDefinition, EventsOptions, SubmissionOutcome } from "@chia1104/motoko-core";
import { decodeCursor, encodeCursor } from "@chia1104/motoko-wire";
import type { MotokoEvent, StreamItem } from "@chia1104/motoko-wire";

import type { SessionRef } from "../driver.ts";
import { eventsOf, startsRun } from "../log.ts";
import type { AssistantEntry, EndEntry, LoggedEntry } from "../log.ts";
import type { LiveNotice, StoredSubmission } from "../store.ts";

import type { Engine } from "./engine.ts";

const WITHDRAWN: SubmissionOutcome = { status: "unanswered", reason: "withdrawn" };

type LiveEvent = LiveNotice & { type: "live" };

/**
 * A session's notices, for one reader of it. A `changed` notice marks the session as changed until the reader takes
 * the mark, which it does to read the session. It stops listening as soon as `stop` aborts.
 */
class Notices {
  #changed = true;
  #closed = false;
  #wake: (() => void) | undefined;
  readonly #stop: AbortSignal;
  readonly #unsubscribe: () => void;

  /** `live` takes the events that stream before their step commits. A reader without it is not woken for them. */
  constructor(engine: Engine, ref: SessionRef, stop: AbortSignal, live?: (notice: LiveEvent) => void) {
    this.#stop = stop;
    this.#unsubscribe = engine.subscribe(ref, (notice) => {
      if (notice.type === "changed") this.#changed = true;
      else if (live === undefined) return;
      else live(notice);
      this.#notify();
    });
    stop.addEventListener("abort", this.close);
  }

  /** Whether the session may have changed since the reader last took the mark. It has when the reader starts. */
  get changed(): boolean {
    return this.#changed;
  }

  get stopped(): boolean {
    return this.#stop.aborted;
  }

  /** Whether the session may have changed, which this clears. */
  take(): boolean {
    const changed = this.#changed;
    this.#changed = false;
    return changed;
  }

  /**
   * Resolves at the next notice, or at once when the session has changed or a signal has aborted. With `recheckMs`,
   * it resolves after that long without a notice too, with the session marked as changed.
   */
  wait(recheckMs?: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.#changed || this.#closed || this.stopped) return resolve();
      const recheck =
        recheckMs === undefined
          ? undefined
          : setTimeout(() => {
              this.#changed = true;
              this.#notify();
            }, recheckMs);
      this.#wake = () => {
        clearTimeout(recheck);
        resolve();
      };
    });
  }

  readonly close = (): void => {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
    this.#stop.removeEventListener("abort", this.close);
    this.#notify();
  };

  #notify(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }
}

/** Aborts once the runtime closes or the caller's signal aborts. */
const stopOf = (engine: Engine, signal: AbortSignal | undefined): AbortSignal =>
  signal === undefined ? engine.closing.signal : AbortSignal.any([engine.closing.signal, signal]);

function outcomeOf(agent: AgentDefinition, end: EndEntry, reply: AssistantEntry | undefined): SubmissionOutcome {
  if (end.reason === "done") {
    return reply === undefined
      ? { status: "answered", text: "" }
      : { status: "answered", ...replyAnswer(agent, reply.message) };
  }
  return {
    status: "unanswered",
    reason: end.reason,
    ...(end.code !== undefined && { code: end.code }),
    ...(end.error !== undefined && { error: end.error }),
  };
}

/** What a read of a submission's outcome has found so far: whether its input, and the newest reply after it. */
interface Scan {
  found: boolean;
  reply?: AssistantEntry;
}

/** Reads `entries` on from `scan` to the end of the run of the submission's input, and gives its outcome once there. */
function scanFor(
  agent: AgentDefinition,
  submissionId: string,
  scan: Scan,
  entries: readonly LoggedEntry[],
): SubmissionOutcome | undefined {
  for (const { entry } of entries) {
    if (!scan.found) {
      scan.found = (entry.type === "user" || entry.type === "continue") && entry.submissionId === submissionId;
    } else if (entry.type === "assistant") {
      scan.reply = entry;
    } else if (entry.type === "end") {
      return outcomeOf(agent, entry, scan.reply);
    }
  }
  return undefined;
}

/**
 * How each of a session's submissions settled, by its `requestId`, read from its log as `log` holds it up to its head,
 * in one pass: `undefined` for one whose run goes on. An input the log does not hold was withdrawn.
 */
export function outcomesIn(
  agent: AgentDefinition,
  submissions: Readonly<Record<string, StoredSubmission>>,
  log: readonly LoggedEntry[],
): Map<string, SubmissionOutcome | undefined> {
  // Each input the log holds, by its submission: how its run ended, once it has. A run's end settles every input it
  // took, each with the newest reply that came after it.
  const settled = new Map<string, SubmissionOutcome | undefined>();
  let open: { readonly submissionId: string; readonly at: number }[] = [];
  let reply: { readonly entry: AssistantEntry; readonly at: number } | undefined;
  for (const [at, { entry }] of log.entries()) {
    if (entry.type === "user" || entry.type === "continue") {
      settled.set(entry.submissionId, undefined);
      open.push({ submissionId: entry.submissionId, at });
    } else if (entry.type === "assistant") {
      reply = { entry, at };
    } else if (entry.type === "end") {
      for (const input of open) {
        const answer = reply !== undefined && reply.at > input.at ? reply.entry : undefined;
        settled.set(input.submissionId, outcomeOf(agent, entry, answer));
      }
      open = [];
    }
  }
  return new Map(
    Object.entries(submissions).map(([requestId, { submissionId, outcome, dropped }]) => [
      requestId,
      outcome ?? (dropped === true || !settled.has(submissionId) ? WITHDRAWN : settled.get(submissionId)),
    ]),
  );
}

/**
 * How a submission settled, once it has. It settles as soon as the caller's signal aborts, with its reason, or the
 * runtime closes, with `InstanceClosedError`, even while a read is going on, and stops the reading then.
 */
export function wait(
  engine: Engine,
  ref: SessionRef,
  submissionId: string,
  signal?: AbortSignal,
): Promise<SubmissionOutcome> {
  if (signal?.aborted === true) return Promise.reject(signal.reason);
  const closing = engine.closing.signal;
  const closed = () => new InstanceClosedError(ref.scope, "closed");
  if (closing.aborted) return Promise.reject(closed());
  // The reading stops in the turn the runtime closes or the caller aborts, so a read that came back in that turn
  // reads nothing more.
  const outcome = settled(engine, ref, submissionId, stopOf(engine, signal));
  return untilAborted(untilAborted(outcome, closing, closed), signal);
}

/**
 * Reads the log from the entry the submission became, which its stored submission names, on to the end of its run, a
 * commit at a time. It reads the session again on every `changed` notice, and every `waitRecheckMs` without one.
 */
async function settled(
  engine: Engine,
  ref: SessionRef,
  submissionId: string,
  stop: AbortSignal,
): Promise<SubmissionOutcome> {
  let from: number | undefined;
  const scan: Scan = { found: false };
  // A wait that settled stops listening at once, even while a read it started is still going on.
  const notices = new Notices(engine, ref, stop);
  try {
    for (;;) {
      stop.throwIfAborted();
      if (notices.take()) {
        const stored = await engine.store.read(ref.scope, ref.sessionId);
        stop.throwIfAborted();
        if (stored === undefined) throw new SessionNotFoundError(ref.sessionId);
        const { doc } = stored;
        const submitted = Object.values(doc.submissions).find((known) => known.submissionId === submissionId);
        if (submitted === undefined) {
          throw new InvalidRequestError(`Submission ${submissionId} is not one of session ${ref.sessionId}'s`);
        }
        if (submitted.outcome !== undefined) return submitted.outcome;
        if (from === undefined) {
          if (submitted.dropped === true) return WITHDRAWN;
          if (submitted.placed !== undefined) from = submitted.placed;
          // A document stored before `placed` names no entry for an input a run took, so look for it from the start.
          else if (!doc.queue.some((input) => input.submissionId === submissionId)) from = 1;
        }
        if (from !== undefined) {
          const entries = await engine.entries(ref, doc, from);
          stop.throwIfAborted();
          const outcome = scanFor(engine.agentOf(ref.scope, doc), submissionId, scan, entries);
          if (outcome !== undefined) return outcome;
          from = doc.head + 1;
          if (!scan.found) {
            // A session deleted while its entries were read reads as an empty log.
            const still = await engine.store.read(ref.scope, ref.sessionId);
            if (still === undefined) throw new SessionNotFoundError(ref.sessionId);
            return WITHDRAWN;
          }
        }
      }
      await notices.wait(engine.waitRecheckMs);
    }
  } finally {
    notices.close();
  }
}

/**
 * The session's events from the cursor `options.from`, or from its start, on as they happen. With `live: false`, one
 * read of the store, which ends at its head: it takes no live notices, so it shows nothing a step streams before it
 * commits.
 */
export async function* events(
  engine: Engine,
  ref: SessionRef,
  options: EventsOptions = {},
): AsyncGenerator<StreamItem> {
  engine.checkOpen(ref.scope);
  const from = options.from === undefined ? undefined : decodeCursor(String(options.from));
  if (options.from !== undefined && from?.session !== ref.sessionId) {
    throw new InvalidCursorError(String(options.from));
  }
  let delivered = from?.entry ?? 0;
  let run = typeof from?.run === "number" ? from.run : undefined;
  let shownQueue = from === undefined ? "[]" : undefined;
  let shownRetry = from === undefined ? "" : undefined;
  let shownCompaction = from === undefined ? "" : undefined;
  let first = true;
  const at = (entry: number, event: MotokoEvent): StreamItem => ({
    cursor: encodeCursor({ session: ref.sessionId, entry, ...(run !== undefined && { run }) }),
    event,
  });
  /**
   * Reads the store, and resolves what changed since the last read, up to its head, or `undefined` once the session is
   * gone. The reader yields the items itself, since delegating with `yield*` delays each item by a few microtasks.
   */
  async function read(): Promise<StreamItem[] | undefined> {
    const stored = await engine.store.read(ref.scope, ref.sessionId);
    if (stored === undefined) {
      if (first) throw new SessionNotFoundError(ref.sessionId);
      return undefined;
    }
    first = false;
    const { doc } = stored;
    const agent = engine.agentOf(ref.scope, doc);
    const out: StreamItem[] = [];
    if (delivered > doc.head) {
      delivered = 0;
      run = undefined;
      shownQueue = shownRetry = shownCompaction = undefined;
      out.push(at(0, { type: "stream:reset" }));
    }
    const entries = await engine.log(ref, delivered);
    for (const logged of entries) {
      if (logged.seq > doc.head) break;
      if (startsRun(logged.entry)) run = logged.seq;
      if (logged.entry.type === "end") run = undefined;
      const events = eventsOf(agent, logged);
      delivered = logged.seq;
      for (const [index, event] of events.entries()) {
        out.push(at(index === events.length - 1 ? delivered : delivered - 1, event));
      }
    }
    delivered = Math.max(delivered, doc.head);
    const items = doc.queue.map(({ submissionId, text, whenBusy, details }) => ({
      submissionId,
      text,
      whenBusy,
      ...(details !== undefined && { details }),
    }));
    const queue = JSON.stringify(items);
    if (queue !== shownQueue) {
      shownQueue = queue;
      out.push(at(delivered, { type: "queue", items }));
    }
    const retry = doc.retry === undefined ? "" : String(doc.retry.at);
    if (retry !== shownRetry) {
      shownRetry = retry;
      out.push(
        at(
          delivered,
          doc.retry === undefined
            ? { type: "retry:end" }
            : { type: "retry:wait", error: doc.retry.error, at: doc.retry.at },
        ),
      );
    }
    const state = doc.compaction;
    const compaction =
      state === undefined ? "" : state.status === "running" ? `running ${state.id}` : `failed ${state.error}`;
    if (compaction !== shownCompaction) {
      shownCompaction = compaction;
      out.push(
        at(
          delivered,
          state?.status === "running"
            ? { type: "compaction:start", reason: state.reason }
            : state === undefined
              ? { type: "compaction:end" }
              : { type: "compaction:end", error: state.error },
        ),
      );
    }
    return out;
  }
  const stop = stopOf(engine, options.signal);
  if (options.live === false) {
    if (stop.aborted) return;
    for (const item of (await read()) ?? []) yield item;
    return;
  }
  const pending: LiveEvent[] = [];
  const notices = new Notices(engine, ref, stop, (notice) => pending.push(notice));
  try {
    while (!notices.stopped) {
      if (notices.take()) {
        const items = await read();
        if (items === undefined) return;
        for (const item of items) yield item;
      }
      while (pending.length > 0 && !notices.changed) {
        const notice = pending[0]!;
        if (notice.head > delivered) break;
        pending.shift();
        if (notice.head === delivered) yield at(delivered, notice.event);
      }
      if (pending.length === 0 || pending[0]!.head > delivered) await notices.wait();
    }
  } finally {
    notices.close();
  }
}
