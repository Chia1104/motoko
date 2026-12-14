import {
  assertScope,
  InvalidRequestError,
  nothingSpent,
  parseSnapshot,
  resultText,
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
import { wait } from "./engine/readers.ts";
import { openRun } from "./log.ts";
import type { Entry, LoggedEntry } from "./log.ts";
import type { SessionDoc, StoredSession, StoredSubmission } from "./store.ts";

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

async function sessionOf(engine: Engine, scope: StorageScope, { id, doc }: StoredSession): Promise<SessionSnapshot> {
  const log = (await engine.store.entries(scope, id, 0)).filter(({ seq }) => seq <= doc.head);
  const waiting = waitingOf(doc, log);
  if (waiting !== undefined) throw new SessionUnsettledError(id, waiting);
  const submissions: SnapshotSubmission[] = [];
  for (const [requestId, { submissionId, title }] of Object.entries(doc.submissions)) {
    const outcome = await wait(engine, { scope, sessionId: id }, submissionId);
    submissions.push({ requestId, submissionId, ...(title !== undefined && { title }), outcome });
  }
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
    ...(doc.requestId !== undefined && doc.parent === undefined && { requestId: doc.requestId }),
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

/** The document and log of a session the import makes as `id`, in which nothing waits. */
async function importedSession(
  engine: Engine,
  scope: StorageScope,
  agent: AgentDefinition,
  session: SessionSnapshot,
  id: string,
  ids: ReadonlyMap<string, string>,
): Promise<{ doc: SessionDoc; entries: LoggedEntry[] }> {
  const { settings } = session;
  const seqs = session.history.map((_entry, index) => index + 1);
  // An input of the history has no submission of the snapshot's to name it, as the runtime that ran it took it by
  // entry. Each gets an id of its own, which no `wait` names.
  const submissionOf = () => crypto.randomUUID();
  const entries: LoggedEntry[] = [];
  for (const [index, entry] of session.history.entries()) {
    entries.push({ seq: seqs[index]!, entry: await entryOf(engine, scope, id, entry, seqs, ids, submissionOf) });
  }
  const compaction = session.history.findLast((entry) => entry.type === "compaction");
  const submissions: Record<string, StoredSubmission> = {};
  for (const { requestId, submissionId, title, outcome } of session.submissions) {
    submissions[requestId] = { submissionId, ...(title !== undefined && { title }), outcome };
  }
  const doc: SessionDoc = {
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.requestId !== undefined && { requestId: session.requestId }),
    importedFrom: session.id,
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
    head: entries.length,
    ...(compaction?.type === "compaction" && { context: seqs[compaction.firstKept] ?? entries.length + 1 }),
    active: false,
    queue: [],
    submissions,
  };
  return { doc, entries };
}

/** Makes the sessions of a snapshot in the instance of its scope. */
export async function importInstance(
  engine: Engine,
  roots: ReadonlyMap<string, AgentDefinition>,
  value: InstanceSnapshot,
): Promise<ImportResult> {
  const snapshot = parseSnapshot(value);
  const scope = { kind: snapshot.scope.kind, name: snapshot.scope.name };
  assertScope(scope);
  if (!roots.has(scope.kind)) throw new InvalidRequestError(`The runtime serves no agent of kind \`${scope.kind}\``);
  engine.checkOpen(scope);
  const made = new Map<string, StoredSession>();
  const own = new Set(snapshot.sessions.map(({ id }) => id));
  for (const stored of await engine.store.list(scope)) {
    const from = stored.doc.importedFrom;
    if (from === undefined || !own.has(from)) {
      throw new InvalidRequestError(
        `Instance ${scope.kind}/${scope.name} holds session ${stored.id}, which the snapshot did not make`,
      );
    }
    made.set(from, stored);
  }
  const ids = new Map(snapshot.sessions.map(({ id }) => [id, made.get(id)?.id ?? crypto.randomUUID()]));
  for (const session of snapshot.sessions) {
    const kind = session.agent ?? scope.kind;
    const agent = engine.agents.get(kind);
    if (agent === undefined) throw new InvalidRequestError(`The runtime serves no agent of kind \`${kind}\``);
    const id = ids.get(session.id)!;
    const { doc, entries } = await importedSession(engine, scope, agent, session, id, ids);
    // It is made empty, then its log lands in one commit, so a session an import made but did not fill is one whose
    // head is behind its history's, which the import run again fills.
    const stored =
      made.get(session.id) ??
      (await engine.store.create(scope, {
        id,
        doc: { ...doc, head: 0 },
        ...(session.requestId !== undefined && { requestId: session.requestId }),
      }));
    if (stored.id !== id)
      throw new InvalidRequestError(`Session ${stored.id} already took requestId ${session.requestId}`);
    if (stored.doc.head < entries.length) {
      const committed = await engine.store.commit(scope, id, { version: stored.version, doc, entries });
      if (!committed) throw new InvalidRequestError(`Session ${id} changed while it was imported`);
    }
  }
  return { scope, sessionIds: Object.fromEntries(ids) };
}
