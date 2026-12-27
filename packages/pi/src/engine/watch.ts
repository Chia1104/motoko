import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry } from "@earendil-works/pi-durable";
import type {
  Conversation,
  ConversationView,
  ConversationWindow,
  Cursor as PiCursor,
  EntryId,
  EntryRecord,
  Harness,
  Observation,
  Storage,
} from "@earendil-works/pi-durable";

import { InvalidCursorError } from "@chia1104/motoko-core";
import type { ModelRef } from "@chia1104/motoko-core";
import { decodeCursor, encodeCursor } from "@chia1104/motoko-wire";
import type { MotokoEvent, Cursor, CursorPosition, RunStatus, StreamItem } from "@chia1104/motoko-wire";

import { decisionsOf, gateOfTask } from "./approvals.ts";
import { callsOf } from "./calls.ts";
import { ContinueEntry, isInput, joinsRun, pagesOf } from "./inputs.ts";
import type { Opened } from "./opened.ts";
import { inboxOf, liveOf, newestOf, stoppedOr, Transcriber } from "./transcriber.ts";
import type { Endings, History, Position, RunEnding, ToolInfo, Transcribed } from "./transcriber.ts";
import { BudgetStopsDoc, budgetStopOf } from "./usage.ts";

const context = BACKGROUND_CONTEXT;
const PAGE = 200;
const WINDOW: ConversationWindow = { min: 1, max: 32 };

const busy = (view: ConversationView) => {
  const live = liveOf(view);
  return live?.run !== undefined || (live?.compactions?.length ?? 0) > 0 || (inboxOf(view)?.items.length ?? 0) > 0;
};

/** A model request that failed, or a compaction that got no summary for another reason. */
export interface RequestFailure {
  readonly purpose: "reply" | "compaction";
  /** The model of a reply's request. pi-durable does not say which model a summary was asked of. */
  readonly model?: ModelRef;
  /** The provider's own text, which clients are not shown. */
  readonly error: string;
  /** The request that failed, from 1. */
  readonly attempt: number;
  /** The run or the compaction ended with it, so it is not sent again. */
  readonly gaveUp: boolean;
}

/** The model requests that the commit from `was` to `next` says failed. */
function failedRequests(was: ConversationView, next: ConversationView): RequestFailure[] {
  const before = liveOf(was);
  const now = liveOf(next);
  const newest = newestOf(was);
  const replies = next.entries.flatMap((entry): RequestFailure[] => {
    if (entry.id <= newest || !AssistantEntry.is(entry)) return [];
    const message = entry.model?.[0];
    if (message?.role !== "assistant" || message.stopReason !== "error") return [];
    return [
      {
        purpose: "reply",
        model: { provider: message.provider, modelId: message.model },
        error: message.errorMessage ?? "The model request failed",
        attempt: before?.generation?.attempt ?? 1,
        // A retry and a compaction after an overflow keep the run going.
        gaveUp: before?.run === undefined || now?.run?.taskId !== before.run.taskId,
      },
    ];
  });
  const statusBefore = (taskId: number) => before?.compactions?.find((status) => status.taskId === taskId);
  const summaries = (now?.compactions ?? []).flatMap(({ taskId, attempt, retry }): RequestFailure[] =>
    retry === undefined || statusBefore(taskId)?.retry !== undefined
      ? []
      : [{ purpose: "compaction", error: retry.error, attempt, gaveUp: false }],
  );
  const failure = now?.compactionFailure;
  if (failure !== undefined && failure.taskId !== before?.compactionFailure?.taskId) {
    const attempt = statusBefore(failure.taskId)?.attempt ?? 1;
    summaries.push({ purpose: "compaction", error: failure.error, attempt, gaveUp: true });
  }
  return [...replies, ...summaries];
}

// SAFETY: entry ids are numbers under pi-durable's brand; these bound scans of real ids.
const entryId = (id: number) => id as EntryId;

async function* pages(
  conversation: Conversation,
  min: number | undefined,
  max: number,
): AsyncGenerator<readonly EntryRecord[]> {
  if (max < 1 || (min !== undefined && min > max)) return;
  const query = {
    ...(min !== undefined && { minEntryId: entryId(min) }),
    maxEntryId: entryId(max),
    order: "ascending",
  } as const;
  yield* pagesOf((cursor) => conversation.entries(query, PAGE, cursor, context));
}

export async function entryAt(conversation: Conversation, id: number): Promise<EntryRecord | undefined> {
  const page = await conversation.entries({ minEntryId: entryId(id), maxEntryId: entryId(id) }, 1, undefined, context);
  return page.items[0];
}

async function runStartBefore(conversation: Conversation, at: number): Promise<number | undefined> {
  if (at < 1) return undefined;
  const read: EntryRecord[] = [];
  let next = 0;
  let cursor: PiCursor | undefined;
  let done = false;
  for (;;) {
    for (; next < read.length; next += 1) {
      const entry = read[next]!;
      if (ContinueEntry.is(entry)) return entry.id;
      if (!isInput(entry)) continue;
      const previous = read[next + 1];
      const reply = read.slice(next + 1).find((before) => AssistantEntry.is(before));
      if (!done && (previous === undefined || reply === undefined)) break;
      if (joinsRun(entry, previous, reply) === undefined) return entry.id;
    }
    if (done) return undefined;
    const page = await conversation.entries({ maxEntryId: entryId(at), order: "descending" }, 50, cursor, context);
    read.push(...page.items);
    cursor = page.next;
    done = cursor === undefined;
  }
}

/** pi-durable settles an orphaned run's inputs with why it was orphaned; `pi.live` says `orphaned`. */
const ORPHANED = new Set(["missing_task", "task_too_old", "migration_failed"]);

/** Why the run that took an unanswered submission ended. An orphaned run's inputs carry why it was orphaned. */
export function runEndingOf({ reason, detail }: { readonly reason: string; readonly detail?: unknown }): RunEnding {
  if (ORPHANED.has(reason)) return { reason: "orphaned", detail: reason };
  return { reason, ...(typeof detail === "string" && { detail }) };
}

/**
 * pi-durable commits each run's settlement with the run's end and keeps it, whereas `pi.live` keeps only the newest
 * run's. pi-durable scans submissions only on the Storage, so this reads the instance's Storage.
 */
async function endingsOf(harness: Harness, storage: Storage, conversation: Conversation): Promise<Endings> {
  const stopped = (await harness.snapshot(BudgetStopsDoc, conversation.id, context))?.stopped ?? {};
  const inputs = new Map<number, RunEnding>();
  const continues = new Map<number, RunEnding>();
  const query = { conversationId: conversation.id, status: "unanswered" } as const;
  for await (const records of pagesOf((cursor) => storage.scanSubmissions(query, PAGE, cursor, context))) {
    for (const record of records) {
      if (record.status !== "unanswered") continue;
      const ending = stoppedOr(runEndingOf(record), stopped[String(record.id)]);
      if (record.type === "input" && record.entry !== undefined) inputs.set(record.entry, ending);
      else if (record.type === "continue") continues.set(record.id, ending);
    }
  }
  return { inputs, continues };
}

export function historyOf({
  harness,
  storage,
  conversation,
}: Pick<SessionWatchOptions, "harness" | "storage" | "conversation">): History {
  return {
    pages: (min, max) => pages(conversation, min, max),
    entry: (id) => entryAt(conversation, id),
    runStart: (at) => runStartBefore(conversation, at),
    decisions: () => decisionsOf(harness, conversation.id),
    gate: (taskId) => gateOfTask(harness, taskId),
    calls: () => callsOf(harness, conversation.id),
    endings: () => endingsOf(harness, storage, conversation),
    budgetStop: (inputs) => budgetStopOf(harness, conversation.id, inputs),
  };
}

interface Logged {
  readonly item: StreamItem;
  readonly position: Position;
}

interface Reader {
  seq: number;
  position: Position;
}

export interface SessionWatchOptions {
  readonly harness: Harness;
  /** The Storage the Harness was opened on, for the reads pi-durable offers only there. */
  readonly storage: Storage;
  readonly conversation: Conversation;
  readonly info: (toolName: string) => ToolInfo;
  readonly report: (error: unknown) => void;
  /** Hears each event of a commit as it joins the log, whether or not the session has a reader. It must not throw. */
  readonly heard: (event: MotokoEvent) => void;
  /** Hears each model request that a commit says failed. It must not throw. */
  readonly failed: (failure: RequestFailure) => void;
  readonly onClose: () => void;
}

export class SessionWatch {
  readonly epoch: string = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  readonly ready: Promise<void>;
  readonly #options: SessionWatchOptions;
  readonly #session: string;
  readonly #history: History;
  readonly #transcriber: Transcriber;
  #observation: Observation<ConversationView> | undefined;
  #view: ConversationView | undefined;
  #log: Logged[] = [];
  #base = 0;
  #currentRun = 0;
  #previousRun = 0;
  readonly #readers = new Set<Reader>();
  readonly #waiters = new Set<() => void>();
  #holds = 0;
  #queued = 0;
  #chain: Promise<void> = Promise.resolve();
  #built = false;
  #closed = false;

  constructor(options: SessionWatchOptions) {
    this.#options = options;
    this.#session = String(options.conversation.id);
    this.#history = historyOf(options);
    this.#transcriber = new Transcriber(this.#history, options.info);
    this.ready = this.#start();
  }

  get held(): { readonly events: number; readonly readers: number } {
    return { events: this.#log.length, readers: this.#readers.size };
  }

  get #end(): number {
    return this.#base + this.#log.length;
  }

  get #newest(): number {
    return this.#transcriber.position.entry;
  }

  hold(): () => void {
    this.#holds += 1;
    return () => {
      this.#holds -= 1;
      this.#settle();
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#observation?.detach();
    this.#observation = undefined;
    this.#log = [];
    this.#readers.clear();
    this.#wake();
    this.#options.onClose();
  }

  #settle() {
    if (this.#closed || !this.#built || this.#holds > 0 || this.#queued > 0) return;
    if (this.#view !== undefined && busy(this.#view)) return;
    this.close();
  }

  #cursor(position: Position, log?: { epoch: string; seq: number }): Cursor {
    const at: CursorPosition = {
      session: this.#session,
      entry: position.entry,
      ...(position.run !== undefined && { run: position.run }),
      ...(log !== undefined && { log }),
    };
    return encodeCursor(at);
  }

  async #start(): Promise<void> {
    const { harness, conversation } = this.#options;
    const waiting: ConversationView[] = [];
    let take = (view: ConversationView) => {
      waiting.push(view);
    };
    const observation = await harness.observeConversation(
      conversation.id,
      {
        // pi-durable calls this as it adopts a commit, where nothing may wait or throw, so this only records the view.
        advance(call) {
          if (call.kind === "value") take(call.value);
        },
        end: () => this.close(),
      },
      context,
      WINDOW,
    );
    if (this.#closed) {
      observation.detach();
      return;
    }
    this.#observation = observation;
    try {
      this.#view = observation.value;
      await this.#transcriber.start(observation.value);
    } catch (error) {
      this.close();
      throw error;
    }
    this.#built = true;
    take = (next) => this.#enqueue(() => this.#step(next));
    for (const next of waiting) take(next);
    this.#settle();
  }

  #enqueue(task: () => Promise<void>) {
    this.#queued += 1;
    this.#chain = this.#chain
      .then(task)
      .catch((error: unknown) => {
        if (!this.#closed) this.#options.report(error);
      })
      .finally(() => {
        this.#queued -= 1;
        this.#settle();
      });
  }

  #inChain<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#enqueue(async () => {
        try {
          resolve(await task());
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  async #step(next: ConversationView) {
    if (this.#closed || !this.#view) return;
    const was = this.#view;
    const transcribed = await this.#transcriber.commit(was, next);
    this.#view = next;
    for (const { event, position } of transcribed) this.#push(event, position);
    for (const failure of failedRequests(was, next)) this.#options.failed(failure);
  }

  #push(event: MotokoEvent, position: Position) {
    if (this.#closed) return;
    const seq = this.#end + 1;
    this.#log.push({ item: { cursor: this.#cursor(position, { epoch: this.epoch, seq }), event }, position });
    if (event.type === "run:start") {
      this.#previousRun = this.#currentRun;
      this.#currentRun = seq - 1;
      this.#trim();
    }
    this.#options.heard(event);
    this.#wake();
  }

  #trim() {
    let keep = this.#currentRun;
    for (const reader of this.#readers) keep = Math.min(keep, reader.seq);
    keep = Math.max(keep, this.#previousRun);
    if (keep <= this.#base) return;
    this.#log.splice(0, keep - this.#base);
    this.#base = keep;
  }

  #wake() {
    for (const waiter of [...this.#waiters]) waiter();
  }

  #next(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        this.#waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      this.#waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  #parse(from: Cursor | string | undefined): CursorPosition | undefined {
    if (from === undefined) return undefined;
    const position = decodeCursor(from);
    if (position === undefined || position.session !== this.#session) throw new InvalidCursorError(from);
    if (position.log?.epoch === this.epoch && position.log.seq > this.#end) throw new InvalidCursorError(from);
    return position;
  }

  /**
   * The session's events after `from`, then on as they commit. With `live` false, it ends at the newest commit: a
   * catch-up ends where it joins the log, and a reader still in the log ends at the log's end as it found it.
   */
  async *read(
    from: Cursor | string | undefined,
    signal: AbortSignal | undefined,
    live = true,
  ): AsyncGenerator<StreamItem, void, undefined> {
    const release = this.hold();
    let reader: Reader | undefined;
    try {
      await this.ready;
      const start = this.#parse(from);
      let position: Position | undefined = start;
      if (start?.log?.epoch === this.epoch && start.log.seq >= this.#base && !this.#closed) {
        reader = { seq: start.log.seq, position: start };
        this.#readers.add(reader);
      }
      const until = live ? Number.POSITIVE_INFINITY : this.#end;
      while (!this.#closed && !signal?.aborted) {
        if (reader === undefined) {
          reader = yield* this.#catchUp(position);
          if (reader === undefined || !live) return;
        }
        while (reader.seq >= this.#base && reader.seq < Math.min(this.#end, until)) {
          const logged = this.#log[reader.seq - this.#base]!;
          reader.seq += 1;
          reader.position = logged.position;
          yield logged.item;
          if (this.#closed || signal?.aborted) return;
          if (reader.seq > this.#currentRun && this.#base < this.#currentRun) this.#trim();
        }
        if (reader.seq < this.#base) {
          this.#readers.delete(reader);
          position = reader.position;
          reader = undefined;
          continue;
        }
        if (!live || this.#closed || signal?.aborted) return;
        await this.#next(signal);
      }
    } finally {
      if (reader) this.#readers.delete(reader);
      release();
    }
  }

  /** Runs `work` with the session's events followed, so what it commits reaches the session's readers. */
  async during<T>(work: () => Promise<T>): Promise<T> {
    const release = this.hold();
    try {
      await this.ready;
      return await work();
    } finally {
      release();
    }
  }

  /** The session's status as its view folds the commits the watch has seen, which it reads in turn after them. */
  status(): Promise<RunStatus> {
    return this.during(() => this.#inChain(async () => this.#transcriber.status));
  }

  /**
   * The events a reader from the session's start reads up to its newest commit, without following it on, each with the
   * committed entry it came from.
   */
  transcript(): Promise<Transcribed[]> {
    return this.during(async () => {
      const transcriber = new Transcriber(this.#history, this.#options.info);
      const out: Transcribed[] = [];
      for await (const page of transcriber.replay(this.#newest)) out.push(...page);
      const rest = await this.#inChain(async () => {
        const view = this.#view;
        return view === undefined ? [] : transcriber.catchUp(this.#newest, view);
      });
      return [...out, ...rest];
    });
  }

  async *#catchUp(from: Position | undefined): AsyncGenerator<StreamItem, Reader | undefined, undefined> {
    const { info } = this.#options;
    let transcriber = new Transcriber(this.#history, info);
    const held: Logged[] = [];
    const hold = (transcribed: readonly Transcribed[]) => {
      for (const { event, position } of transcribed) {
        held.push({ item: { cursor: this.#cursor(position), event }, position });
      }
    };
    try {
      if (from !== undefined && !(await transcriber.restore(from))) {
        transcriber = new Transcriber(this.#history, info);
        yield { cursor: this.#cursor({ entry: 0 }), event: { type: "stream:reset" } };
      }
      hold(transcriber.standing(this.#view));
      for await (const page of transcriber.replay(this.#newest)) {
        hold(page);
        for (const { item } of held.splice(0, held.length - 1)) yield item;
      }
      const reader = await this.#inChain(async (): Promise<Reader | undefined> => {
        if (this.#closed || !this.#view) return undefined;
        hold(await transcriber.catchUp(this.#newest, this.#view));
        if (this.#closed) return undefined;
        const joined: Reader = { seq: this.#end, position: transcriber.position };
        this.#readers.add(joined);
        const last = held.at(-1);
        if (last) {
          held[held.length - 1] = {
            ...last,
            item: { ...last.item, cursor: this.#cursor(last.position, { epoch: this.epoch, seq: joined.seq }) },
          };
        }
        return joined;
      });
      for (const { item } of held.splice(0)) yield item;
      return reader;
    } catch (error) {
      if (this.#closed) return undefined;
      throw error;
    }
  }
}

interface SessionWatchesOptions {
  info(opened: Opened, conversation: Conversation): SessionWatchOptions["info"];
  readonly report: SessionWatchOptions["report"];
  heard(sessionId: string, event: MotokoEvent): void;
  failed(sessionId: string, failure: RequestFailure): void;
}

/** An instance's watches, one for each of its sessions that has a reader, a call under way or work. */
export class SessionWatches {
  readonly #watches = new Map<Conversation["id"], SessionWatch>();
  readonly #options: SessionWatchesOptions;

  constructor(options: SessionWatchesOptions) {
    this.#options = options;
  }

  /** How much the watches hold in memory. */
  get held(): { readonly sessions: number; readonly events: number; readonly readers: number } {
    let events = 0;
    let readers = 0;
    for (const watch of this.#watches.values()) {
      events += watch.held.events;
      readers += watch.held.readers;
    }
    return { sessions: this.#watches.size, events, readers };
  }

  /** The session's watch, which starts at its first use and is forgotten once it closes. */
  of(opened: Opened, conversation: Conversation): SessionWatch {
    const existing = this.#watches.get(conversation.id);
    if (existing) return existing;
    const watch = new SessionWatch({
      harness: opened.harness,
      storage: opened.storage,
      conversation,
      info: this.#options.info(opened, conversation),
      report: this.#options.report,
      heard: (event) => this.#options.heard(String(conversation.id), event),
      failed: (failure) => this.#options.failed(String(conversation.id), failure),
      onClose: () => void this.#watches.delete(conversation.id),
    });
    this.#watches.set(conversation.id, watch);
    watch.ready.catch(() => undefined);
    return watch;
  }

  close(id: Conversation["id"]): void {
    this.#watches.get(id)?.close();
  }

  closeAll(): void {
    for (const watch of [...this.#watches.values()]) watch.close();
  }
}
