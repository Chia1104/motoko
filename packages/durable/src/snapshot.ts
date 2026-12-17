import {
  heldSessions,
  InvalidRequestError,
  keptImages,
  nothingSpent,
  prepareSnapshot,
  resultText,
  sessionModel,
  SessionUnsettledError,
  snapshotImage,
  withChildren,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  HistoryEntry,
  ImportResult,
  InstanceSnapshot,
  SessionSnapshot,
  SnapshotImage,
  PreparedSnapshot,
  SnapshotSubmission,
  StorageScope,
} from "@chia1104/motoko-core";
import type { StoredImage } from "@chia1104/motoko-wire";

import type { Engine } from "./engine/engine.ts";
import { outcomesIn } from "./engine/readers.ts";
import { openRun } from "./log.ts";
import type { Entry, LoggedEntry } from "./log.ts";
import type { ImportedSession, SessionDoc, StoredSession, StoredSubmission } from "./store.ts";

/** What keeps a session from being exported, or `undefined` for a session with no work left. */
function waitingOf(doc: SessionDoc, log: readonly LoggedEntry[]): string | undefined {
  if (openRun(log) !== undefined) return "a run is going on";
  if (doc.queue.length > 0) return "an input waits for a run";
  if (doc.replies !== undefined && doc.replies.length > 0) return "an ask's answer waits to be delivered";
  if (doc.compaction?.status === "running") return "a compaction is under way";
  return undefined;
}

/** A session's images as a snapshot carries them: by their bytes, or as missing for one the store no longer holds. */
async function carried(engine: Engine, scope: StorageScope, images: readonly StoredImage[]): Promise<SnapshotImage[]> {
  const out: SnapshotImage[] = [];
  for (const image of images) out.push(await snapshotImage(engine.images, scope, image));
  return out;
}

/** The log's entries as a history: what the model read and the stream showed, without how the runtime worked. */
async function historyOf(engine: Engine, scope: StorageScope, log: readonly LoggedEntry[]): Promise<HistoryEntry[]> {
  const history: HistoryEntry[] = [];
  const seqs: number[] = [];
  const keep = (seq: number, entry: HistoryEntry) => {
    history.push(entry);
    seqs.push(seq);
  };
  for (const { seq, entry } of log) {
    switch (entry.type) {
      case "user": {
        const images = entry.images === undefined ? undefined : await carried(engine, scope, entry.images);
        keep(seq, {
          type: "user",
          text: entry.text,
          ...(images !== undefined && images.length > 0 && { images }),
          at: entry.at,
          ...(entry.joined !== undefined && { joined: entry.joined }),
          ...(entry.metadata !== undefined && { metadata: entry.metadata }),
        });
        break;
      }
      case "continue":
        keep(seq, { type: "continue", at: entry.at });
        break;
      case "assistant":
        keep(seq, { type: "assistant", message: entry.message });
        break;
      case "ask":
        keep(seq, { ...entry, type: "approval" });
        break;
      case "decision":
      case "delegate":
      case "end":
        keep(seq, entry);
        break;
      case "result": {
        const { images: stored = [], text, ...rest } = entry;
        const images = await carried(engine, scope, stored);
        keep(seq, {
          ...rest,
          content: [{ type: "text", text }, ...images.map((image) => ({ type: "image" as const, ...image }))],
        });
        break;
      }
      case "compaction": {
        const firstKept = seqs.findIndex((kept) => kept >= entry.firstKept);
        keep(seq, { ...entry, firstKept: firstKept === -1 ? history.length : firstKept });
        break;
      }
      case "system":
      case "claim":
      case "defer":
      case "wait":
      case "reply":
        break;
    }
  }
  return history;
}

async function sessionOf(engine: Engine, scope: StorageScope, stored: StoredSession): Promise<SessionSnapshot> {
  const { id, doc } = stored;
  const log = (await engine.store.entries(scope, id, 0)).filter(({ seq }) => seq <= doc.head);
  const waiting = waitingOf(doc, log);
  if (waiting !== undefined) throw new SessionUnsettledError(id, waiting);
  const outcomes = outcomesIn(engine.agentOf(scope, doc), doc.submissions, log);
  const submissions = Object.entries(doc.submissions).map(([requestId, submitted]): SnapshotSubmission => {
    const outcome = outcomes.get(requestId);
    if (outcome === undefined) throw new SessionUnsettledError(id, "a run is going on");
    const { title } = submitted;
    return { requestId, ...(title !== undefined && { title }), outcome };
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
    // A child's requestId is its delegate's, which only that delegate's call looks it up by.
    ...(stored.requestId !== undefined && doc.parent === undefined && { requestId: stored.requestId }),
    settings: {
      model: doc.model,
      ...(doc.thinkingLevel !== undefined && { thinkingLevel: doc.thinkingLevel }),
      ...(doc.maxTurns !== undefined && { maxTurns: doc.maxTurns }),
      ...(doc.tools !== undefined && { tools: doc.tools }),
      ...(doc.requiresApproval !== undefined && { requiresApproval: doc.requiresApproval }),
      ...(doc.budget !== undefined && { budget: doc.budget }),
    },
    history: await historyOf(engine, scope, log),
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

/** A history entry as the log holds it, with its images kept as the runtime keeps them, for the session `owner`. */
async function entryOf(
  engine: Engine,
  scope: StorageScope,
  owner: string,
  entry: HistoryEntry,
  seqs: readonly number[],
): Promise<Entry> {
  const kept = (images: readonly SnapshotImage[]) => keptImages(engine.images, scope, owner, images);
  // An input of the history has no submission of the snapshot's to name it, as the runtime that ran it took it by
  // entry. Each gets an id of its own, which no `wait` names.
  switch (entry.type) {
    case "user": {
      const { images, ...rest } = entry;
      return {
        ...rest,
        ...(images !== undefined && { images: await kept(images) }),
        submissionId: crypto.randomUUID(),
      };
    }
    case "continue":
      return { ...entry, submissionId: crypto.randomUUID() };
    case "approval":
      return { ...entry, type: "ask" };
    case "result": {
      // The log keeps a result as its text, then its images, so text that came after an image goes before it.
      const { content, ...rest } = entry;
      const images = await kept(content.flatMap(({ type: _type, ...part }) => ("text" in part ? [] : [part])));
      return { ...rest, text: resultText(content), ...(images.length > 0 && { images }) };
    }
    case "compaction":
      return { ...entry, firstKept: seqs[entry.firstKept] ?? seqs.length + 1 };
    default:
      return entry;
  }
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
      session.submissions.map(({ requestId, title, outcome }): [string, StoredSubmission] => [
        requestId,
        { submissionId: crypto.randomUUID(), ...(title !== undefined && { title }), outcome },
      ]),
    ),
  };
}

/** The log of a session the import makes as `id`, its images put in the image store first. */
async function importedLog(
  engine: Engine,
  scope: StorageScope,
  session: SessionSnapshot,
  id: string,
  ids: ReadonlyMap<string, string>,
): Promise<LoggedEntry[]> {
  const seqs = session.history.map((_entry, index) => index + 1);
  const entries: LoggedEntry[] = [];
  for (const [index, entry] of withChildren(session.history, ids).entries()) {
    entries.push({ seq: seqs[index]!, entry: await entryOf(engine, scope, id, entry, seqs) });
  }
  return entries;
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
      entries: await importedLog(engine, scope, session, id, ids),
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
