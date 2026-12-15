import {
  assertScope,
  InvalidRequestError,
  nothingSpent,
  parseSnapshot,
  snapshotAgents,
  snapshotDigest,
  resultText,
  scopeKey,
  withChild,
  sessionModel,
  SessionUnsettledError,
  storeImages,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  HistoryEntry,
  ImportResult,
  InstanceSnapshot,
  SessionSnapshot,
  SnapshotSubmission,
  StorageScope,
} from "@chia1104/motoko-core";
import type { Image, StoredImage } from "@chia1104/motoko-wire";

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

/** A session's images as a snapshot carries them, by their bytes. An image the store no longer holds goes without. */
async function bytesOf(engine: Engine, scope: StorageScope, images: readonly StoredImage[]): Promise<Image[]> {
  const out: Image[] = [];
  for (const image of images) {
    if ("data" in image) out.push(image);
    else {
      const data = await engine.images?.reader.read(scope, image.ref);
      if (data !== undefined) out.push({ mimeType: image.mimeType, data });
    }
  }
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
        const images = entry.images === undefined ? undefined : await bytesOf(engine, scope, entry.images);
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
        const images = await bytesOf(engine, scope, stored);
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
    const { submissionId, title } = submitted;
    return { requestId, submissionId, ...(title !== undefined && { title }), outcome };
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

/** A history entry as the log holds it, with its images kept as the runtime keeps them and its child's id remapped. */
async function entryOf(
  engine: Engine,
  scope: StorageScope,
  owner: string,
  entry: HistoryEntry,
  seqs: readonly number[],
  ids: ReadonlyMap<string, string>,
  submissionOf: () => string,
): Promise<Entry> {
  const kept = async (images: readonly Image[] | undefined): Promise<readonly StoredImage[] | undefined> =>
    images === undefined || engine.images === undefined ? images : storeImages(engine.images, scope, owner, images);
  switch (entry.type) {
    case "user": {
      const images = await kept(entry.images);
      return { ...entry, ...(images !== undefined && { images }), submissionId: submissionOf() };
    }
    case "continue":
      return { ...entry, submissionId: submissionOf() };
    case "approval":
      return { ...entry, type: "ask" };
    case "delegate":
      return { ...entry, sessionId: ids.get(entry.sessionId)! };
    case "result": {
      // The log keeps a result as its text, then its images, so text that came after an image goes before it.
      const { content, ...rest } = withChild(entry, ids);
      const images = await kept(content.flatMap(({ type: _type, ...part }) => ("data" in part ? [part] : [])));
      return {
        ...rest,
        text: resultText(content),
        ...(images !== undefined && images.length > 0 && { images }),
      };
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
    submissions: Object.fromEntries(
      session.submissions.map(({ requestId, submissionId, title, outcome }): [string, StoredSubmission] => [
        requestId,
        { submissionId, ...(title !== undefined && { title }), outcome },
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
  // An input of the history has no submission of the snapshot's to name it, as the runtime that ran it took it by
  // entry. Each gets an id of its own, which no `wait` names.
  const submissionOf = () => crypto.randomUUID();
  const entries: LoggedEntry[] = [];
  for (const [index, entry] of session.history.entries()) {
    entries.push({ seq: seqs[index]!, entry: await entryOf(engine, scope, id, entry, seqs, ids, submissionOf) });
  }
  return entries;
}

/**
 * The id an import gives a session: a UUID made from `seed`, so every import of one snapshot gives each of its sessions
 * the same id, and a history names each child by it.
 */
async function importedId(seed: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed));
  const bytes = new Uint8Array(hash, 0, 16);
  // RFC 9562's version 8, for a UUID made of the app's own bits, and its variant.
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The ids an import gives the sessions of the snapshot of `digest`, by their ids in it. Each is made from the digest and
 * its id in the snapshot, but the first session's, which is made from the scope alone: every import into the scope gives
 * its first session that id, so of imports that race into an instance, the store lets only one write.
 */
async function importedIds(scope: StorageScope, snapshot: InstanceSnapshot, digest: string) {
  const ids = new Map<string, string>();
  for (const [index, { id }] of snapshot.sessions.entries()) {
    // A digest is hex, so neither seed can be the other.
    ids.set(id, await importedId(index === 0 ? `\u0000${scopeKey(scope)}` : `${digest}\u0000${id}`));
  }
  return ids;
}

/**
 * The ids of the sessions `stored` holds, by their ids in the snapshot of `digest`, when it holds that snapshot's
 * sessions alone. Throws `InvalidRequestError` for a session the snapshot did not make.
 */
function heldOf(
  scope: StorageScope,
  snapshot: InstanceSnapshot,
  digest: string,
  stored: readonly StoredSession[],
): Map<string, string> {
  const own = new Set(snapshot.sessions.map(({ id }) => id));
  const held = new Map<string, string>();
  for (const { id, doc } of stored) {
    if (doc.imported === undefined || !own.has(doc.imported.from)) {
      throw new InvalidRequestError(
        `Instance ${scope.kind}/${scope.name} holds session ${id}, which the snapshot did not make`,
      );
    }
    if (doc.imported.snapshot !== digest) {
      throw new InvalidRequestError(`Instance ${scope.kind}/${scope.name} holds the sessions of another snapshot`);
    }
    held.set(doc.imported.from, id);
  }
  return held;
}

/**
 * Makes the sessions of a snapshot in the instance of its scope, which holds no session, with one `import` of the store,
 * so they land together or not at all. Their images go in the image store first. An instance that holds the
 * snapshot's sessions already, as an import run again or one that raced this one made them, resolves their ids, and
 * one that holds another session is refused before anything is written.
 */
export async function importInstance(
  engine: Engine,
  roots: ReadonlyMap<string, AgentDefinition>,
  value: InstanceSnapshot,
): Promise<ImportResult> {
  const snapshot = parseSnapshot(value);
  const scope = { kind: snapshot.scope.kind, name: snapshot.scope.name };
  assertScope(scope);
  const root = roots.get(scope.kind);
  if (root === undefined) throw new InvalidRequestError(`The runtime serves no agent of kind \`${scope.kind}\``);
  const agents = snapshotAgents(snapshot, root);
  engine.checkOpen(scope);
  const digest = await snapshotDigest(snapshot);
  const resultOf = (ids: ReadonlyMap<string, string>): ImportResult => ({ scope, sessionIds: Object.fromEntries(ids) });
  const held = heldOf(scope, snapshot, digest, await engine.store.list(scope));
  if (held.size > 0) return resultOf(held);
  const ids = await importedIds(scope, snapshot, digest);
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
  // A refused import is one that met a session written since the instance was read: an import of this snapshot or
  // another, or a create, that raced this one.
  while (!(await engine.store.import(scope, sessions))) {
    const raced = heldOf(scope, snapshot, digest, await engine.store.list(scope));
    if (raced.size > 0) return resultOf(raced);
  }
  return resultOf(ids);
}
