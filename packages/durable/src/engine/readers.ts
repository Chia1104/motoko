import {
  InstanceClosedError,
  InvalidCursorError,
  InvalidRequestError,
  SessionNotFoundError,
  untilAborted,
} from "@chia1104/motoko-core";
import type { EventsOptions, SubmissionOutcome } from "@chia1104/motoko-core";
import { decodeCursor, encodeCursor } from "@chia1104/motoko-wire";
import type { MotokoEvent, StreamItem } from "@chia1104/motoko-wire";

import type { SessionRef } from "../driver.ts";
import { eventsOf, replyText, startsRun } from "../log.ts";
import type { AssistantEntry, EndEntry } from "../log.ts";
import { topicOf } from "../store.ts";
import type { LiveNotice } from "../store.ts";

import { TIMING } from "./engine.ts";
import type { Engine } from "./engine.ts";

const WITHDRAWN: SubmissionOutcome = { status: "unanswered", reason: "withdrawn" };

type LiveEvent = LiveNotice & { type: "live" };

/**
 * A session's notices, for one reader of it. A `changed` notice marks the session as changed until the reader takes
 * the mark, which it does to read the session. It stops listening as soon as one of `signals` aborts.
 */
class Notices {
  #changed = true;
  #closed = false;
  #wake: (() => void) | undefined;
  readonly #signals: readonly AbortSignal[];
  readonly #unsubscribe: () => void;

  /** `live` takes the events that stream before their step commits. A reader without it is not woken for them. */
  constructor(engine: Engine, ref: SessionRef, signals: readonly AbortSignal[], live?: (notice: LiveEvent) => void) {
    this.#signals = signals;
    this.#unsubscribe = engine.live.subscribe(topicOf(ref.scope, ref.sessionId), (notice) => {
      if (notice.type === "changed") this.#changed = true;
      else if (live === undefined) return;
      else live(notice);
      this.#notify();
    });
    for (const signal of signals) signal.addEventListener("abort", this.close);
  }

  /** Whether the session may have changed since the reader last took the mark. It has when the reader starts. */
  get changed(): boolean {
    return this.#changed;
  }

  get stopped(): boolean {
    return this.#signals.some((signal) => signal.aborted);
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
    for (const signal of this.#signals) signal.removeEventListener("abort", this.close);
    this.#notify();
  };

  #notify(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }
}

function outcomeOf(end: EndEntry, reply: AssistantEntry | undefined): SubmissionOutcome {
  if (end.reason === "done") {
    return { status: "answered", text: reply === undefined ? "" : replyText(reply.message).text };
  }
  return {
    status: "unanswered",
    reason: end.reason,
    ...(end.code !== undefined && { code: end.code }),
    ...(end.error !== undefined && { error: end.error }),
  };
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
  // Stops the reading in the turn the runtime closes or the caller aborts, so a read that came back in that turn
  // reads nothing more.
  const stop = new AbortController();
  const halt = () => stop.abort();
  closing.addEventListener("abort", halt);
  signal?.addEventListener("abort", halt);
  const outcome = settled(engine, ref, submissionId, stop.signal);
  return untilAborted(untilAborted(outcome, closing, closed), signal).finally(() => {
    closing.removeEventListener("abort", halt);
    signal?.removeEventListener("abort", halt);
  });
}

/**
 * Reads the log from the entry the submission became, which its stored submission names, on to the end of its run, a
 * commit at a time. It reads the session again on every `changed` notice, and every `TIMING.recheckMs` without one.
 */
async function settled(
  engine: Engine,
  ref: SessionRef,
  submissionId: string,
  stop: AbortSignal,
): Promise<SubmissionOutcome> {
  let from: number | undefined;
  let found = false;
  let reply: AssistantEntry | undefined;
  // A wait that settled stops listening at once, even while a read it started is still going on.
  const notices = new Notices(engine, ref, [stop]);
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
        if (from === undefined) {
          if (submitted.dropped === true) return WITHDRAWN;
          if (submitted.placed !== undefined) from = submitted.placed;
          // A document stored before `placed` names no entry for an input a run took, so look for it from the start.
          else if (!doc.queue.some((input) => input.submissionId === submissionId)) from = 1;
        }
        if (from !== undefined) {
          const entries = await engine.entries(ref, doc, from);
          stop.throwIfAborted();
          for (const { entry } of entries) {
            if (!found) {
              found = (entry.type === "user" || entry.type === "continue") && entry.submissionId === submissionId;
            } else if (entry.type === "assistant") {
              reply = entry;
            } else if (entry.type === "end") {
              return outcomeOf(entry, reply);
            }
          }
          from = doc.head + 1;
          if (!found) {
            // A session deleted while its entries were read reads as an empty log.
            const still = await engine.store.read(ref.scope, ref.sessionId);
            if (still === undefined) throw new SessionNotFoundError(ref.sessionId);
            return WITHDRAWN;
          }
        }
      }
      await notices.wait(TIMING.recheckMs);
    }
  } finally {
    notices.close();
  }
}

/** The session's events from the cursor `options.from`, or from its start, on as they happen. */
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
  const pending: LiveEvent[] = [];
  const signals = [options.signal, engine.closing.signal].filter((signal) => signal !== undefined);
  const notices = new Notices(engine, ref, signals, (notice) => pending.push(notice));
  const at = (entry: number, event: MotokoEvent): StreamItem => ({
    cursor: encodeCursor({ session: ref.sessionId, entry, ...(run !== undefined && { run }) }),
    event,
  });
  try {
    while (!notices.stopped) {
      if (notices.take()) {
        const stored = await engine.store.read(ref.scope, ref.sessionId);
        if (stored === undefined) {
          if (first) throw new SessionNotFoundError(ref.sessionId);
          return;
        }
        first = false;
        const { doc } = stored;
        const agent = engine.agentOf(ref.scope, doc);
        if (delivered > doc.head) {
          delivered = 0;
          run = undefined;
          shownQueue = shownRetry = shownCompaction = undefined;
          yield at(0, { type: "stream:reset" });
        }
        const entries = await engine.store.entries(ref.scope, ref.sessionId, delivered);
        for (const logged of entries) {
          if (logged.seq > doc.head) break;
          if (startsRun(logged.entry)) run = logged.seq;
          if (logged.entry.type === "end") run = undefined;
          const events = eventsOf(agent, logged);
          delivered = logged.seq;
          for (const [index, event] of events.entries()) {
            yield at(index === events.length - 1 ? delivered : delivered - 1, event);
          }
        }
        delivered = Math.max(delivered, doc.head);
        const items = doc.queue.map(({ submissionId, text, whenBusy }) => ({ submissionId, text, whenBusy }));
        const queue = JSON.stringify(items);
        if (queue !== shownQueue) {
          shownQueue = queue;
          yield at(delivered, { type: "queue", items });
        }
        const retry = doc.retry === undefined ? "" : String(doc.retry.at);
        if (retry !== shownRetry) {
          shownRetry = retry;
          yield at(
            delivered,
            doc.retry === undefined
              ? { type: "retry:end" }
              : { type: "retry:wait", error: doc.retry.error, at: doc.retry.at },
          );
        }
        const state = doc.compaction;
        const compaction =
          state === undefined ? "" : state.status === "running" ? `running ${state.id}` : `failed ${state.error}`;
        if (compaction !== shownCompaction) {
          shownCompaction = compaction;
          yield at(
            delivered,
            state?.status === "running"
              ? { type: "compaction:start", reason: state.reason }
              : state === undefined
                ? { type: "compaction:end" }
                : { type: "compaction:end", error: state.error },
          );
        }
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
