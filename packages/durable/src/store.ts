import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

import type {
  InputApprovalRule,
  JsonObject,
  ModelRef,
  RunAnswer,
  SessionBudget,
  StorageScope,
  StoredApprovalRule,
  StoredInputChange,
  StoredState,
  StoredToolSelection,
  SubmissionOutcome,
} from "@chia1104/motoko-core";
import { scopeKey } from "@chia1104/motoko-core";
import type { MotokoEvent, CompactionReason, ReplyAddress, Spent, StoredImage } from "@chia1104/motoko-wire";

import type { LoggedEntry } from "./log.ts";

/**
 * A compaction that waits for its summary, which the driver's next step asks for, or why the newest one failed. `id`
 * tells one compaction from the next, and `retry` is when a summary request that failed for a passing reason goes
 * again. `holds` is the run whose model request waits for it, which ends with `model_error` when no summary lands:
 * with `overflow`, the provider's error that started it, or else with the compaction's.
 */
export type CompactionState =
  | {
      readonly status: "running";
      readonly id: string;
      readonly reason: CompactionReason;
      readonly instructions?: string;
      readonly retry?: { readonly attempt: number; readonly at: number };
      readonly holds?: { readonly run: number; readonly overflow?: string };
    }
  | { readonly status: "failed"; readonly error: string };

/**
 * An ask whose answer is not delivered yet: its `requestId`, the input it submitted, and where the answer goes. `answer`
 * is set for an ask whose input an abort dropped, which no run answers, and once a delivery failed, so the deliveries
 * after it send the same answer without reading the log. `failed` counts the deliveries that failed, and says when the
 * next one goes and when the first one went.
 */
export interface PendingReply {
  readonly requestId: string;
  readonly submissionId: string;
  readonly to: ReplyAddress;
  readonly answer?: RunAnswer;
  readonly failed?: { readonly attempts: number; readonly at: number; readonly since: number };
  /** The seq of the entry its input became, once a run took it. */
  readonly placed?: number;
}

/** What a `submit` or `continue` returned, and where its input went. */
export interface StoredSubmission {
  readonly submissionId: string;
  readonly title?: string;
  /** The seq of the entry the input became, once a run took it. */
  readonly placed?: number;
  /** Set for an input withdrawn, or dropped with an aborted run, before a run took it. */
  readonly dropped?: true;
  /** Set for an ask, whose asker waits for its answer. */
  readonly ask?: true;
  /** How it settled, for a submission an `import` made, which settled in the runtime it came from. */
  readonly outcome?: SubmissionOutcome;
}

/** An input waiting for a run. */
export interface QueuedInput {
  readonly submissionId: string;
  readonly text: string;
  readonly images?: readonly StoredImage[];
  /** What the model reads after the text, which clients are not shown. */
  readonly context?: readonly string[];
  readonly whenBusy: "queue" | "steer";
  readonly at: number;
  readonly metadata?: JsonObject;
  /** The app's view model of the input for clients. */
  readonly details?: JsonObject;
  /** The tiers the input gates in the run that takes it. */
  readonly requiresApproval?: InputApprovalRule;
  /** What the input changes in what the session runs with, in the commit that takes it into a run. */
  readonly configure?: StoredInputChange;
  /** Set for an ask. */
  readonly ask?: true;
}

/**
 * Everything about a session but its log, as one JSON document. A store keeps it whole and never reads into it; the
 * runtime changes it only through `SessionStore.commit`.
 */
export interface SessionDoc {
  readonly createdAt: number;
  readonly updatedAt: number;
  /**
   * For a session an `import` made: its id in the snapshot, and the snapshot's digest, by which an import of that
   * snapshot finds it and an import of another is refused.
   */
  readonly imported?: { readonly from: string; readonly snapshot: string };
  /** The name `rename` gave it. */
  readonly title?: string;
  /** The start of its first message, its title until it is renamed. */
  readonly firstMessage?: string;
  readonly metadata?: JsonObject;
  /** The kind of the sub-agent a child session runs. Absent for a session of its instance's agent. */
  readonly agent?: string;
  /** The session whose delegate's call owns a child session. */
  readonly parent?: { readonly sessionId: string };
  readonly model: ModelRef;
  /**
   * The id its model requests give pi-ai as `sessionId`, which a provider keys its prompt cache, connections and
   * continued replies on.
   */
  readonly providerSessionId: string;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly maxTurns?: number;
  readonly maxToolCalls?: number;
  readonly maxRunCost?: number;
  /**
   * Which of its agent's tools it may use, as `createSession` or `configure` selected them, when not all of them. The
   * runtime resolves it against the agent's tools at each use, so a list leaves out a tool the agent gains later, and
   * `{ remove }` keeps it.
   */
  readonly tools?: StoredToolSelection;
  readonly requiresApproval?: StoredApprovalRule;
  /** The states its tools keep (`defineState`), by name. Absent before the first change. */
  readonly state?: StoredState;
  /** How much it may spend, its child sessions' spending included. */
  readonly budget?: SessionBudget;
  /** What its own model requests spent, added in the commit that records each response. Absent before the first. */
  readonly spent?: Spent;
  /** The seq of its newest entry; 0 before the first. */
  readonly head: number;
  /** The seq of the entry that started the run going on. */
  readonly run?: number;
  /** The seq of the first entry the model reads, which the newest compaction kept. Absent before the first. */
  readonly context?: number;
  /** Whether a driver is responsible for it: set when it gets work, cleared when its loop finds none. */
  readonly active: boolean;
  /** The run `abort` stopped, which its loop ends as aborted. */
  readonly abort?: number;
  /**
   * Set as a step of the run sends a model request, until the step commits what came of it. A step that was cut off
   * leaves it behind. `shared` is set by a step that sends one while it is set already, as a second driver does, or the
   * step called again after it was cut off. It then stays until the run's next reply or its end, as a step whose request
   * failed cannot tell whether the other one still streams. An `abort` that finds it sets `endsBy`: until then, only a
   * step that sent a request ends the run, so the reply it got so far is kept.
   */
  readonly requesting?: { readonly shared?: true; readonly endsBy?: number };
  readonly queue: readonly QueuedInput[];
  /**
   * The inputs `abort` took from the queue and has not handed back yet, oldest first. They stay after a call that failed
   * once its commit landed, such as one whose driver's `start` threw, for the next `abort` to hand back. Absent when
   * there are none.
   */
  readonly withdrawn?: readonly QueuedInput[];
  /**
   * The milliseconds the run going on spent in model requests and tool calls, kept while its agent has a time limit
   * (`maxRunMs`).
   */
  readonly worked?: number;
  /** A failed model request that waits to be sent again: its attempt, when it goes, and why the last one failed. */
  readonly retry?: { readonly attempt: number; readonly at: number; readonly error: string };
  /** A compaction that waits for its summary, or why the newest one failed, until a later one succeeds. */
  readonly compaction?: CompactionState;
  /** The asks whose answers wait to be delivered, oldest first. Absent when there are none. */
  readonly replies?: readonly PendingReply[];
  /** What each `submit` and `continue` returned, by its `requestId`, and where its input went. */
  readonly submissions: Readonly<Record<string, StoredSubmission>>;
}

/** A session as its store holds it. `version` changes with every commit. */
export interface StoredSession {
  readonly id: string;
  readonly version: number;
  readonly doc: SessionDoc;
  /** The `requestId` the session was created with, if any. */
  readonly requestId?: string;
}

/** A session an `import` makes: its document, and its log from seq 1. */
export interface ImportedSession {
  readonly id: string;
  readonly doc: SessionDoc;
  readonly requestId?: string;
  readonly entries: readonly LoggedEntry[];
}

export interface SessionCommit {
  /** The version the commit read. The commit applies only while the session is still at it. */
  readonly version: number;
  /** The document that replaces the session's. */
  readonly doc: SessionDoc;
  /** Entries appended to the session's log, numbered on from the head the commit read. */
  readonly entries: readonly LoggedEntry[];
  /**
   * Sessions the commit makes as it lands, in order: the child sessions of a delegate's call, which the entry that
   * names them commits with. Each has an id no session of the scope has, and no two share one.
   */
  readonly children?: readonly { readonly id: string; readonly doc: SessionDoc }[];
}

/**
 * Where the durable runtime keeps its sessions: one document and one append-only log per session. Every write is a
 * compare-and-set on the session's version, so the store needs no lock and no lease. The documents and entries are
 * JSON, which a store saves and returns unchanged.
 */
export interface SessionStore {
  /**
   * Creates a session at version 1 with an empty log. With `requestId`, a session of the scope already created with it
   * is returned instead, as it is now. Every read returns the `requestId` a session was created with.
   */
  create(
    scope: StorageScope,
    session: { readonly id: string; readonly doc: SessionDoc; readonly requestId?: string },
  ): Promise<StoredSession>;
  /**
   * Makes `sessions`, one or more, each at version 1 with its document and log, in one atomic write, in their order,
   * while the scope holds no session. No two of them share an id or a `requestId`. Resolves false, writing nothing, when
   * the scope holds a session: of imports that race into a scope that holds none, exactly one writes. A `create` that
   * races it may land beside its sessions, as the app keeps a scope from being written while it imports. A failure of
   * the store's own rejects, as every call's does.
   */
  import(scope: StorageScope, sessions: readonly ImportedSession[]): Promise<boolean>;
  /** The scope's sessions, oldest first. */
  list(scope: StorageScope): Promise<StoredSession[]>;
  read(scope: StorageScope, id: string): Promise<StoredSession | undefined>;
  /** The session's entries after seq `after`, in order. */
  entries(scope: StorageScope, id: string, after: number): Promise<LoggedEntry[]>;
  /**
   * Replaces the document, appends the entries and makes `change.children`, each at version 1 with an empty log and
   * after the scope's other sessions, in one atomic write, if the session is still at `change.version`. Resolves false, writing
   * nothing, when it is not or when the session is gone.
   */
  commit(scope: StorageScope, id: string, change: SessionCommit): Promise<boolean>;
  /** Removes the session and its log. */
  delete(scope: StorageScope, id: string): Promise<void>;
}

/**
 * What a live channel carries for one session. `changed` follows every commit, so a reader reads the store again.
 * `live` is an event that streams before its step commits, such as a reply's text, made on top of the entry `head`.
 */
export type LiveNotice =
  | { readonly type: "changed" }
  | { readonly type: "live"; readonly head: number; readonly event: MotokoEvent };

/**
 * Carries notices between the processes that serve a session: the one whose step streams and the ones whose readers
 * follow it. `publish` delivers a notice to every listener subscribed to its topic when it is published, in the order
 * published. Notices are JSON.
 */
export interface LiveChannel {
  publish(topic: string, notice: LiveNotice): void | Promise<void>;
  /**
   * Returns the function that unsubscribes, which may finish asynchronously. The runtime reports a `publish` or an
   * unsubscribe that throws or rejects as `live_failed`, and fails no step or reader for it.
   */
  subscribe(topic: string, listener: (notice: LiveNotice) => void): () => void | Promise<void>;
}

/** The topic of a session's notices. */
export const topicOf = (scope: StorageScope, sessionId: string) => `${scopeKey(scope)}:${sessionId}`;

interface MemorySession {
  version: number;
  doc: SessionDoc;
  readonly entries: LoggedEntry[];
  readonly requestId?: string;
}

const copy = <T>(value: T): T => structuredClone(value);

/** A `SessionStore` in this process's memory, for tests and for a process that keeps nothing across restarts. */
export function memorySessionStore(): SessionStore {
  const scopes = new Map<string, Map<string, MemorySession>>();
  const sessionsOf = (scope: StorageScope) => {
    const key = scopeKey(scope);
    let sessions = scopes.get(key);
    if (sessions === undefined) scopes.set(key, (sessions = new Map()));
    return sessions;
  };
  const stored = (id: string, session: MemorySession): StoredSession => ({
    id,
    version: session.version,
    doc: copy(session.doc),
    ...(session.requestId !== undefined && { requestId: session.requestId }),
  });
  return {
    async create(scope, { id, doc, requestId }) {
      const sessions = sessionsOf(scope);
      if (requestId !== undefined) {
        for (const [known, session] of sessions) if (session.requestId === requestId) return stored(known, session);
      }
      const session: MemorySession = {
        version: 1,
        doc: copy(doc),
        entries: [],
        ...(requestId !== undefined && { requestId }),
      };
      sessions.set(id, session);
      return stored(id, session);
    },
    async import(scope, imported) {
      const sessions = sessionsOf(scope);
      if (sessions.size > 0) return false;
      // Every session is copied before any is set, so one that cannot be copied leaves the scope as it was.
      const made = imported.map(({ id, doc, requestId, entries }): [string, MemorySession] => [
        id,
        { version: 1, doc: copy(doc), entries: copy([...entries]), ...(requestId !== undefined && { requestId }) },
      ]);
      for (const [id, session] of made) sessions.set(id, session);
      return true;
    },
    async list(scope) {
      return [...sessionsOf(scope)].map(([id, session]) => stored(id, session));
    },
    async read(scope, id) {
      const session = sessionsOf(scope).get(id);
      return session === undefined ? undefined : stored(id, session);
    },
    async entries(scope, id, after) {
      return copy(
        sessionsOf(scope)
          .get(id)
          ?.entries.filter(({ seq }) => seq > after) ?? [],
      );
    },
    async commit(scope, id, { version, doc, entries, children = [] }) {
      const sessions = sessionsOf(scope);
      const session = sessions.get(id);
      if (session === undefined || session.version !== version) return false;
      const held = children.find((child) => sessions.has(child.id));
      if (held !== undefined) throw new Error(`The scope holds a session ${held.id}`);
      // Everything is copied before anything is set, so a commit that cannot be copied leaves the scope as it was.
      const next = { doc: copy(doc), entries: copy([...entries]) };
      const made = children.map((child): [string, MemorySession] => [
        child.id,
        { version: 1, doc: copy(child.doc), entries: [] },
      ]);
      session.version += 1;
      session.doc = next.doc;
      session.entries.push(...next.entries);
      for (const [child, session] of made) sessions.set(child, session);
      return true;
    },
    async delete(scope, id) {
      sessionsOf(scope).delete(id);
    },
  };
}

/** A `LiveChannel` within this process, for a runtime whose readers and steps share it. */
export function memoryLiveChannel(): LiveChannel {
  const topics = new Map<string, Set<(notice: LiveNotice) => void>>();
  return {
    publish(topic, notice) {
      for (const listener of [...(topics.get(topic) ?? [])]) listener(notice);
    },
    subscribe(topic, listener) {
      let listeners = topics.get(topic);
      if (listeners === undefined) topics.set(topic, (listeners = new Set()));
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) topics.delete(topic);
      };
    },
  };
}
