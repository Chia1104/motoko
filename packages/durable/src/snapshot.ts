import {
  carriedRules,
  heldSessions,
  InvalidRequestError,
  nothingSpent,
  prepareSnapshot,
  sessionModel,
  SessionUnsettledError,
  snapshotHistory,
  storedHistory,
  withChildren,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  HistoryEntry,
  ImportResult,
  InstanceSnapshot,
  PreparedSnapshot,
  SessionSnapshot,
  SnapshotSubmission,
  StorageScope,
} from "@chia1104/motoko-core";
import type { StoredImage } from "@chia1104/motoko-wire";

import type { Engine } from "./engine/engine.ts";
import { outcomesIn } from "./engine/readers.ts";
import { openRun } from "./log.ts";
import type { LoggedEntry } from "./log.ts";
import type { ImportedSession, SessionDoc, StoredSession, StoredSubmission } from "./store.ts";

/** What keeps a session from being exported, or `undefined` for a session with no work left. */
function waitingOf(doc: SessionDoc, log: readonly LoggedEntry[]): string | undefined {
  if (openRun(log) !== undefined) return "a run is going on";
  if (doc.queue.length > 0) return "an input waits for a run";
  if (doc.replies !== undefined && doc.replies.length > 0) return "an ask's answer waits to be delivered";
  if (doc.compaction?.status === "running") return "a compaction is under way";
  return undefined;
}

// A log's entries of the conversation are history entries already, with what the runtime ran them by besides: an
// input's and a continue's submission, an ask's mark, the order a round runs its calls in. Its other entries are how
// the runtime worked, which a history leaves out.

/** The log's entries as a history: what the model read and the stream showed, without how the runtime worked. */
function historyOf(log: readonly LoggedEntry[]): HistoryEntry<StoredImage>[] {
  const history: HistoryEntry<StoredImage>[] = [];
  const seqs: number[] = [];
  const keep = (seq: number, entry: HistoryEntry<StoredImage>) => {
    history.push(entry);
    seqs.push(seq);
  };
  for (const { seq, entry } of log) {
    switch (entry.type) {
      case "user": {
        const { submissionId: _submissionId, ask: _ask, ...rest } = entry;
        keep(seq, rest);
        break;
      }
      case "continue": {
        // The tiers a continue carried on are the runtime's own record of the run before it, which a history holds
        // with that run's inputs and continues.
        const { submissionId: _submissionId, carried: _carried, ...rest } = entry;
        keep(seq, rest);
        break;
      }
      case "assistant":
        keep(seq, { type: "assistant", message: entry.message });
        break;
      case "ask":
        keep(seq, { ...entry, type: "approval" });
        break;
      case "compaction": {
        // It keeps the entries from a seq, which is the history's first entry at or after it.
        const firstKept = seqs.findIndex((kept) => kept >= entry.firstKept);
        keep(seq, { ...entry, firstKept: firstKept === -1 ? history.length : firstKept });
        break;
      }
      case "delegate": {
        // What the call started is the runtime's own, which ended with the call.
        const { started: _started, ...rest } = entry;
        keep(seq, rest);
        break;
      }
      case "decision":
      case "result":
      case "end":
        keep(seq, entry);
        break;
      default:
        break;
    }
  }
  return history;
}

/**
 * A history as the log of a session an import makes: an entry for each, whose seq is its place from 1. An input of
 * the history has no submission of the snapshot's to name it, as the runtime that ran it took it by entry, so each gets
 * an id of its own, which no `wait` names.
 */
function logOf(history: readonly HistoryEntry<StoredImage>[]): LoggedEntry[] {
  const carried = carriedRules(history);
  return history.map((entry, index): LoggedEntry => {
    const seq = index + 1;
    switch (entry.type) {
      case "user":
        return { seq, entry: { ...entry, submissionId: crypto.randomUUID() } };
      case "continue": {
        // A continue keeps the tiers it carried on, which `carriedRule` reads for the next one.
        const rule = carried[index];
        return {
          seq,
          entry: { ...entry, submissionId: crypto.randomUUID(), ...(rule !== undefined && { carried: rule }) },
        };
      }
      case "approval":
        return { seq, entry: { ...entry, type: "ask" } };
      case "compaction":
        return { seq, entry: { ...entry, firstKept: entry.firstKept + 1 } };
      default:
        return { seq, entry };
    }
  });
}

async function sessionOf(engine: Engine, scope: StorageScope, stored: StoredSession): Promise<SessionSnapshot> {
  const { id, doc } = stored;
  const log = (await engine.log({ scope, sessionId: id }, 0)).filter(({ seq }) => seq <= doc.head);
  const waiting = waitingOf(doc, log);
  if (waiting !== undefined) throw new SessionUnsettledError(id, waiting);
  const outcomes = outcomesIn(engine.agentOf(scope, doc), doc.submissions, log);
  // An ask admitted before its submission kept that it is one is known by its input.
  const asked = new Set(log.flatMap(({ entry }) => (entry.type === "user" && entry.ask ? [entry.submissionId] : [])));
  // A record keeps a key of an integer before the others, so the snapshot's order is the requestIds' own. A child
  // session's one submission is its delegate's, by a requestId of the runtime's own, which stays behind.
  const admitted = doc.parent === undefined ? Object.entries(doc.submissions) : [];
  const byRequest = admitted.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const submissions = byRequest.map(([requestId, submitted]): SnapshotSubmission => {
    const outcome = outcomes.get(requestId);
    if (outcome === undefined) throw new SessionUnsettledError(id, "a run is going on");
    const { title } = submitted;
    const ask = submitted.ask === true || asked.has(submitted.submissionId);
    return { requestId, ...(title !== undefined && { title }), ...(ask && { ask }), outcome };
  });
  return {
    id,
    ...(doc.parent !== undefined && { parent: doc.parent }),
    ...(doc.agent !== undefined && { agent: doc.agent }),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...(doc.title !== undefined && { title: doc.title }),
    ...(doc.firstMessage !== undefined && { firstMessage: doc.firstMessage }),
    ...(doc.metadata !== undefined && { metadata: doc.metadata }),
    ...(doc.state !== undefined && { state: doc.state }),
    // A child session the runtime once made with a `create` has a requestId of the runtime's own, which stays behind.
    ...(stored.requestId !== undefined && doc.parent === undefined && { requestId: stored.requestId }),
    settings: {
      model: doc.model,
      ...(doc.thinkingLevel !== undefined && { thinkingLevel: doc.thinkingLevel }),
      ...(doc.maxTurns !== undefined && { maxTurns: doc.maxTurns }),
      ...(doc.tools !== undefined && { tools: doc.tools }),
      ...(doc.requiresApproval !== undefined && { requiresApproval: doc.requiresApproval }),
      ...(doc.budget !== undefined && { budget: doc.budget }),
    },
    history: await snapshotHistory(engine.images, scope, historyOf(log)),
    submissions,
    ownUsage: doc.spent ?? nothingSpent(),
  };
}

/** The sessions of the instance of `scope` as a snapshot. */
export async function exportInstance(engine: Engine, scope: StorageScope): Promise<InstanceSnapshot> {
  engine.checkOpen(scope);
  const sessions: SessionSnapshot[] = [];
  for (const stored of await engine.store.list(scope)) sessions.push(await sessionOf(engine, scope, stored));
  return {
    format: "motoko.instance",
    version: 1,
    scope: { kind: scope.kind, name: scope.name },
    exportedAt: Date.now(),
    sessions,
  };
}

/** The document of a session the import makes, with its log of one entry for each of the history's. */
function importedDoc(
  agent: AgentDefinition,
  session: SessionSnapshot,
  digest: string,
  ids: ReadonlyMap<string, string>,
): SessionDoc {
  const { settings } = session;
  const length = session.history.length;
  const compaction = session.history.findLast((entry) => entry.type === "compaction");
  return {
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    imported: { from: session.id, snapshot: digest },
    ...(session.title !== undefined && { title: session.title }),
    ...(session.firstMessage !== undefined && { firstMessage: session.firstMessage }),
    ...(session.metadata !== undefined && { metadata: session.metadata }),
    ...(session.state !== undefined && { state: session.state }),
    ...(session.agent !== undefined && { agent: session.agent }),
    ...(session.parent !== undefined && {
      parent: { sessionId: ids.get(session.parent.sessionId)!, toolCallId: session.parent.toolCallId },
    }),
    model: sessionModel(agent, settings.model, undefined),
    providerSessionId: crypto.randomUUID(),
    ...(settings.thinkingLevel !== undefined && { thinkingLevel: settings.thinkingLevel }),
    ...(settings.maxTurns !== undefined && { maxTurns: settings.maxTurns }),
    // Stored settings as the session stored them: a selection may name a tool the agent no longer has, which selects
    // nothing.
    ...(settings.tools !== undefined && { tools: settings.tools }),
    ...(settings.requiresApproval !== undefined && { requiresApproval: settings.requiresApproval }),
    ...(settings.budget !== undefined && { budget: settings.budget }),
    spent: session.ownUsage,
    head: length,
    // An entry's seq is its index in the history, from 1.
    ...(compaction?.type === "compaction" && { context: compaction.firstKept + 1 }),
    active: false,
    queue: [],
    // A plain object would take a `requestId` of `__proto__` as its prototype.
    // A carried submission gets an id of this runtime's, as a session does.
    submissions: Object.fromEntries(
      session.submissions.map(({ requestId, title, ask, outcome }): [string, StoredSubmission] => [
        requestId,
        { submissionId: crypto.randomUUID(), ...(title !== undefined && { title }), ...(ask && { ask }), outcome },
      ]),
    ),
  };
}

const heldOf = (scope: StorageScope, prepared: PreparedSnapshot, stored: readonly StoredSession[]) =>
  heldSessions(
    scope,
    prepared,
    stored.map(({ id, doc }) => ({ id, imported: doc.imported })),
  );

/**
 * Makes the sessions of a snapshot in the instance of `scope`, an instance of `agent` that holds no session, with one
 * `import` of the store, so they land together or not at all. Each gets a new id, so none is one a deleted session had,
 * and their images go in the image store first, under those ids. An instance that holds the snapshot's sessions
 * already, as an import run again or one that raced this one made them, resolves their ids, and one that holds another
 * session is refused, before anything is written or as the store refuses the write.
 */
export async function importInstance(
  engine: Engine,
  scope: StorageScope,
  agent: AgentDefinition,
  value: InstanceSnapshot,
): Promise<ImportResult> {
  const prepared = await prepareSnapshot(value, agent);
  const { snapshot, digest, agents } = prepared;
  engine.checkOpen(scope);
  const resultOf = (ids: ReadonlyMap<string, string>): ImportResult => ({ sessionIds: Object.fromEntries(ids) });
  const held = heldOf(scope, prepared, await engine.store.list(scope));
  if (held.size > 0 || snapshot.sessions.length === 0) return resultOf(held);
  const ids = new Map(snapshot.sessions.map(({ id }) => [id, crypto.randomUUID()]));
  const sessions: ImportedSession[] = [];
  for (const session of snapshot.sessions) {
    const id = ids.get(session.id)!;
    sessions.push({
      id,
      doc: importedDoc(agents.get(session.id)!, session, digest, ids),
      entries: logOf(await storedHistory(engine.images, scope, id, withChildren(session.history, ids))),
      ...(session.requestId !== undefined && { requestId: session.requestId }),
    });
  }
  if (await engine.store.import(scope, sessions)) return resultOf(ids);
  // The store refused the write for a session the instance held by then: those of an import of this snapshot that
  // raced this one, whose ids this one resolves, or another's, which `heldOf` refuses.
  const raced = heldOf(scope, prepared, await engine.store.list(scope));
  if (raced.size > 0) return resultOf(raced);
  throw new InvalidRequestError(
    `Instance ${scope.kind}/${scope.name} was written to while it imported: import again once nothing writes to it`,
  );
}
