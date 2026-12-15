import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, CompactionEntry, configure } from "@earendil-works/pi-durable";
import type { Conversation, ConversationId, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";

import {
  InvalidRequestError,
  parseSnapshot,
  snapshotAgents,
  snapshotDigest,
  SessionUnsettledError,
  storedImageOf,
  storeImages,
  summaryText,
  withChild,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  HistoryEntry,
  ImportResult,
  InstanceSnapshot,
  JsonObject,
  ResultPart,
  RuntimeImages,
  SessionSnapshot,
  SnapshotSubmission,
  StorageScope,
  StoredToolSelection,
} from "@chia1104/motoko-core";
import { delegateDetailsSchema } from "@chia1104/motoko-wire";
import type { Image, MotokoEvent, StoredImage } from "@chia1104/motoko-wire";

import { idFromString } from "../ids.ts";

import { extensionName } from "./bind.ts";
import { HistoryRecord, ImportedDoc, recordOf } from "./history.ts";
import type { Opened } from "./opened.ts";
import { outcomeOf } from "./outcomes.ts";
import { SessionsDoc, TitlesDoc } from "./sessions.ts";
import type { SessionRecord } from "./sessions.ts";
import { sessionsSpent } from "./usage.ts";

const context = BACKGROUND_CONTEXT;
const PAGE = 256;

/** What an instance lends its export and its import. */
export interface SnapshotHome {
  readonly scope: StorageScope;
  readonly agent: AgentDefinition;
  /** The instance's agent and its sub-agents, by kind. */
  readonly agents: ReadonlyMap<string, AgentDefinition>;
  readonly images: RuntimeImages | undefined;
  /** The events a reader from the session's start reads up to its newest commit. */
  transcript(opened: Opened, conversation: Conversation): Promise<MotokoEvent[]>;
}

async function entriesOf(conversation: Conversation): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const { items, next } = await conversation.entries({ order: "ascending" }, PAGE, cursor, context);
    entries.push(...items);
    cursor = next;
  } while (cursor !== undefined);
  return entries;
}

/** An image as a snapshot carries it, by its bytes, or `undefined` for one the image store no longer holds. */
async function bytesOf(home: SnapshotHome, image: StoredImage): Promise<Image | undefined> {
  if ("data" in image) return image;
  const data = await home.images?.reader.read(home.scope, image.ref);
  return data === undefined ? undefined : { mimeType: image.mimeType, data };
}

async function imagesOf(home: SnapshotHome, images: readonly StoredImage[] | undefined): Promise<Image[]> {
  const out: Image[] = [];
  for (const image of images ?? []) {
    const bytes = await bytesOf(home, image);
    if (bytes !== undefined) out.push(bytes);
  }
  return out;
}

function metadataOf(entry: EntryRecord | undefined): JsonObject | undefined {
  const data = entry?.data;
  if (typeof data !== "object" || data === null || Array.isArray(data) || !("metadata" in data)) return undefined;
  const { metadata } = data;
  // SAFETY: `submit` keeps an input's metadata as the JSON object the app gave.
  return typeof metadata === "object" && metadata !== null ? (metadata as JsonObject) : undefined;
}

/**
 * The history the events of a session's stream show, with the messages and data of the entries they name: what the
 * model read and the stream showed, without how pi-durable ran it.
 */
async function historyOf(
  home: SnapshotHome,
  events: readonly MotokoEvent[],
  entries: readonly EntryRecord[],
): Promise<HistoryEntry[]> {
  const byId = new Map(entries.map((entry) => [String(entry.id), entry]));
  // The results of each call id, oldest first: two replies may call with one id, and each call's result comes after
  // the reply that made it.
  const results = new Map<string, EntryRecord[]>();
  for (const entry of entries) {
    const [message] = entry.model ?? [];
    if (message?.role !== "toolResult") continue;
    const known = results.get(message.toolCallId);
    if (known === undefined) results.set(message.toolCallId, [entry]);
    else known.push(entry);
  }
  // The entry of the newest reply, after which the results of its calls come.
  let replied = 0;
  const history: HistoryEntry[] = [];
  // The entry behind each history entry, by which a compaction's first kept entry is found.
  const sources: number[] = [];
  let source = 0;
  let at = 0;
  let started = false;
  const asked = new Set<string>();
  const keep = (entry: HistoryEntry, from = source) => {
    history.push(entry);
    sources.push(from);
  };
  const begin = (when: number, from?: number) => {
    if (started) keep({ type: "continue", at: when }, from);
    started = false;
  };
  for (const event of events) {
    switch (event.type) {
      case "run:start":
        started = true;
        break;
      case "user": {
        const entry = byId.get(event.messageId);
        source = entry?.id ?? source;
        at = event.at ?? at;
        const images = await imagesOf(home, event.images);
        const metadata = metadataOf(entry);
        keep({
          type: "user",
          text: event.text,
          ...(images.length > 0 && { images }),
          at,
          ...(!started && { joined: event.steer === true ? "round" : "start" }),
          ...(metadata !== undefined && { metadata }),
        });
        started = false;
        break;
      }
      case "assistant:end": {
        const entry = byId.get(event.messageId);
        const [message] = entry?.model ?? [];
        if (entry === undefined || message?.role !== "assistant") break;
        begin(message.timestamp, entry.id);
        source = entry.id;
        replied = entry.id;
        at = message.timestamp;
        keep({ type: "assistant", message });
        break;
      }
      case "approval:request":
        if (event.parentToolCallId !== undefined) break;
        asked.add(event.toolCallId);
        // SAFETY: the arguments of a call of the model's, which the gate hands on as they are.
        keep({ type: "approval", ...pick(event, "toolCallId", "toolName", "tier"), args: event.args as never });
        break;
      case "approval:resolved":
        if (!asked.has(event.toolCallId)) break;
        keep({
          type: "decision",
          toolCallId: event.toolCallId,
          approved: event.approved,
          ...(event.comment !== undefined && { comment: event.comment }),
        });
        break;
      case "tool:update": {
        const parsed = delegateDetailsSchema.safeParse(event.details);
        if (parsed.success) keep({ type: "delegate", toolCallId: event.toolCallId, ...parsed.data });
        break;
      }
      case "tool:end": {
        const entry = results.get(event.toolCallId)?.find(({ id }) => id > replied);
        const [message] = entry?.model ?? [];
        const content: ResultPart[] = [];
        if (message?.role === "toolResult") {
          for (const part of message.content) {
            if (part.type === "text") content.push({ type: "text", text: part.text });
            else {
              const bytes = await bytesOf(home, storedImageOf(part));
              if (bytes !== undefined) content.push({ type: "image", ...bytes });
            }
          }
        } else content.push({ type: "text", text: event.error ?? "" });
        at = message?.timestamp ?? at;
        keep(
          {
            type: "result",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status: event.status,
            content,
            // SAFETY: a call's details are JSON, which its tool returned.
            ...(event.details !== undefined && { details: event.details as never }),
            at,
          },
          entry?.id ?? source,
        );
        break;
      }
      case "session:compacted": {
        const entry = byId.get(event.messageId);
        if (!CompactionEntry.is(entry)) break;
        const head = entry.head ?? entry.id;
        const firstKept = sources.findIndex((id) => id >= head);
        keep(
          {
            type: "compaction",
            summary: event.summary,
            firstKept: firstKept === -1 ? history.length : firstKept,
            reason: entry.data.reason,
            at: event.at ?? at,
          },
          entry.id,
        );
        break;
      }
      case "run:end":
        begin(at);
        keep({
          type: "end",
          reason: event.reason,
          ...(event.code !== undefined && { code: event.code }),
          ...(event.error !== undefined && { error: event.error }),
          at,
        });
        break;
      default:
        break;
    }
  }
  return history;
}

function pick<T, K extends keyof T>(value: T, ...keys: K[]): Pick<T, K> {
  // SAFETY: each key is copied from `value`, which has it.
  return Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;
}

/** The submissions a session admitted, settled each, with those an import carried. */
async function submissionsOf(
  opened: Opened,
  conversation: Conversation,
  agent: AgentDefinition,
): Promise<SnapshotSubmission[]> {
  const { harness, storage } = opened;
  const out: SnapshotSubmission[] = [];
  const carried = await harness.snapshot(ImportedDoc, conversation.id, context);
  // SAFETY: a JSON copy, as a document is pi-durable's proxy.
  out.push(...(JSON.parse(JSON.stringify(carried?.submissions ?? [])) as SnapshotSubmission[]));
  const titles = (await harness.snapshot(TitlesDoc, conversation.id, context))?.titles ?? {};
  let cursor: Cursor | undefined;
  do {
    const { items, next } = await storage.scanSubmissions({ conversationId: conversation.id }, PAGE, cursor, context);
    for (const item of items) {
      if (item.requestId === undefined || item.type === "write") continue;
      const settled = await (await harness.submission(item.id, context))?.wait(context);
      if (settled === undefined || settled.type === "write") continue;
      const outcome = await outcomeOf(harness, conversation, agent, settled);
      // A `submit` returns the title the session had as it admitted the input, which a continue and an ask do not.
      const title = titles[String(item.id)];
      out.push({
        requestId: item.requestId,
        submissionId: String(item.id),
        ...(title !== undefined && { title }),
        outcome,
      });
    }
    cursor = next;
  } while (cursor !== undefined);
  return out;
}

/** What `export` gives of a session the instance holds. */
async function sessionOf(
  home: SnapshotHome,
  opened: Opened,
  id: string,
  record: SessionRecord,
): Promise<SessionSnapshot> {
  const { harness } = opened;
  const conversationId = idFromString<ConversationId>(id);
  const conversation = conversationId === undefined ? undefined : await harness.conversation(conversationId, context);
  if (conversation === undefined) throw new InvalidRequestError(`Session ${id} has no conversation`);
  const agent = record.agent === undefined ? home.agent : (home.agents.get(record.agent) ?? home.agent);
  const state = await harness.snapshot(AgentDoc, conversation.id, context);
  if (state?.model === undefined) throw new InvalidRequestError(`Session ${id} has no model`);
  // A record from before the runtime kept a selection has pi-durable's filter, which is the tools to remove.
  const tools: StoredToolSelection | undefined =
    record.tools ??
    (state.tools !== undefined && !Array.isArray(state.tools) ? { remove: [...state.tools.remove] } : undefined);
  const events = await home.transcript(opened, conversation);
  return {
    id,
    ...(record.parent !== undefined && { parent: { ...record.parent } }),
    ...(record.agent !== undefined && { agent: record.agent }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.title !== undefined && { title: record.title }),
    ...(record.firstMessage !== undefined && { firstMessage: record.firstMessage }),
    // SAFETY: the runtime checked the metadata was a JSON object. A JSON copy, as a document is pi-durable's proxy.
    ...(record.metadata !== undefined && { metadata: JSON.parse(JSON.stringify(record.metadata)) as JsonObject }),
    ...(record.requestId !== undefined && record.parent === undefined && { requestId: record.requestId }),
    settings: JSON.parse(
      JSON.stringify({
        model: { provider: state.model.provider, modelId: state.model.modelId },
        ...(state.thinkingLevel !== undefined && { thinkingLevel: state.thinkingLevel }),
        ...(state.maxTurns !== undefined && { maxTurns: state.maxTurns }),
        ...(tools !== undefined && { tools }),
        ...(record.requiresApproval !== undefined && { requiresApproval: record.requiresApproval }),
        ...(record.budget !== undefined && { budget: record.budget }),
      }),
    ),
    history: await historyOf(home, events, await entriesOf(conversation)),
    submissions: await submissionsOf(opened, conversation, agent),
    ownUsage: await sessionsSpent(harness, [id]),
  };
}

/** The instance's sessions as a snapshot. Throws `SessionUnsettledError` for a session with work left. */
export async function exportSessions(home: SnapshotHome, opened: Opened): Promise<InstanceSnapshot> {
  const sessions = (await opened.readSessions())?.sessions ?? {};
  const ids = Object.keys(sessions).sort((a, b) => Number(a) - Number(b));
  const { tasks, submissions } = await opened.harness.inspect(context);
  for (const id of ids) {
    const submission = submissions.find(({ conversationId }) => String(conversationId) === id);
    if (submission !== undefined) {
      throw new SessionUnsettledError(
        id,
        submission.status === "queued" ? "an input waits for a run" : "a run is going on",
      );
    }
    const task = tasks.find(({ record }) => String(record.conversationId) === id);
    if (task !== undefined) throw new SessionUnsettledError(id, `its ${task.record.kind} is under way`);
  }
  const out: SessionSnapshot[] = [];
  for (const id of ids) out.push(await sessionOf(home, opened, id, sessions[id]!));
  return {
    format: "motoko.instance",
    version: 1,
    scope: { kind: home.scope.kind, name: home.scope.name },
    exportedAt: Date.now(),
    sessions: out,
  };
}

/** A history entry with its images kept as the runtime keeps them, owned by `owner`, and its child's id remapped. */
async function keptEntry(
  home: SnapshotHome,
  owner: string,
  entry: HistoryEntry,
  ids: ReadonlyMap<string, string>,
): Promise<HistoryEntry<StoredImage>> {
  const kept = (images: readonly Image[]): Promise<readonly StoredImage[]> =>
    home.images === undefined || images.length === 0
      ? Promise.resolve(images)
      : storeImages(home.images, home.scope, owner, images);
  switch (entry.type) {
    case "user":
      return entry.images === undefined ? entry : { ...entry, images: await kept(entry.images) };
    case "delegate":
      return { ...entry, sessionId: ids.get(entry.sessionId)! };
    case "result": {
      const content: ResultPart<StoredImage>[] = [];
      entry = withChild(entry, ids);
      for (const part of entry.content) {
        if (part.type === "text") content.push(part);
        else {
          const [image] = await kept([{ mimeType: part.mimeType, data: part.data }]);
          content.push({ type: "image", ...image! });
        }
      }
      return { ...entry, content };
    }
    default:
      return entry;
  }
}

/**
 * The ids of the sessions `sessions` holds, by their ids in the snapshot of `digest`, when it holds every session of
 * that snapshot and no other, or none when it holds nothing. Throws `InvalidRequestError` for a session the snapshot did
 * not make, and for some of its sessions without the rest, which a delete took.
 */
function heldOf(
  home: SnapshotHome,
  snapshot: InstanceSnapshot,
  digest: string,
  sessions: Readonly<Record<string, SessionRecord>>,
): Map<string, string> {
  const own = new Set(snapshot.sessions.map(({ id }) => id));
  const instance = `${home.scope.kind}/${home.scope.name}`;
  const held = new Map<string, string>();
  for (const [id, record] of Object.entries(sessions)) {
    if (record.imported === undefined || !own.has(record.imported.from)) {
      throw new InvalidRequestError(`Instance ${instance} holds session ${id}, which the snapshot did not make`);
    }
    if (record.imported.snapshot !== digest) {
      throw new InvalidRequestError(`Instance ${instance} holds the sessions of another snapshot`);
    }
    held.set(record.imported.from, id);
  }
  if (held.size > 0 && held.size < own.size) {
    throw new InvalidRequestError(`Instance ${instance} holds only some of the snapshot's sessions`);
  }
  return held;
}

/**
 * Makes the sessions of a snapshot in the instance, which holds no session, so that they land together or not at all.
 * One commit makes a conversation for each, with its settings, and marks each to be erased, so a conversation an import
 * that fails or is refused leaves goes once the instance lets go. Once their images are in the image store, a second
 * commit writes every session's record and history and takes the marks off. An instance that holds the snapshot's
 * sessions already, as an import run again or one that raced this one made them, resolves their ids, and one that
 * holds another session is refused before anything is written.
 */
export async function importSessions(
  home: SnapshotHome,
  opened: Opened,
  value: InstanceSnapshot,
): Promise<ImportResult> {
  const snapshot = parseSnapshot(value);
  if (snapshot.scope.kind !== home.scope.kind || snapshot.scope.name !== home.scope.name) {
    throw new InvalidRequestError("The snapshot is of another instance");
  }
  const { harness } = opened;
  // Every session's agent is found before anything is written.
  const agents = snapshotAgents(snapshot, home.agent);
  const digest = await snapshotDigest(snapshot);
  const resultOf = (ids: ReadonlyMap<string, string>): ImportResult => ({
    scope: { kind: home.scope.kind, name: home.scope.name },
    sessionIds: Object.fromEntries(ids),
  });
  const made = await harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const held = heldOf(home, snapshot, digest, doc.sessions);
    if (held.size > 0) return { held };
    const ids = new Map<string, string>();
    for (const session of snapshot.sessions) {
      const agent = agents.get(session.id)!;
      // Settings as the session stored them: a selection may name a tool the agent no longer has, which selects nothing.
      const { settings } = session;
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const extension =
        session.agent === undefined ? undefined : opened.registry.snapshot().extension(extensionName(agent));
      await configure(tx, id, {
        model: settings.model,
        ...(settings.thinkingLevel !== undefined && { thinkingLevel: settings.thinkingLevel }),
        ...(settings.maxTurns !== undefined && { maxTurns: settings.maxTurns }),
        ...(extension !== undefined && {
          extensions: opened.app.current.selectionOf(agent.kind, extension),
          tools: null,
        }),
        ...(settings.tools !== undefined && opened.toolsChange(agent, settings.tools)),
      });
      doc.erasing.push(id);
      ids.set(session.id, String(id));
    }
    return { ids };
  }, context);
  if (made.held !== undefined) return resultOf(made.held);
  const { ids } = made;
  const histories = new Map<string, HistoryEntry<StoredImage>[]>();
  for (const session of snapshot.sessions) {
    const id = ids.get(session.id)!;
    const history: HistoryEntry<StoredImage>[] = [];
    for (const entry of session.history) history.push(await keptEntry(home, id, entry, ids));
    histories.set(session.id, history);
  }
  const landed = await harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    // An import of this snapshot that raced this one wrote first.
    const held = heldOf(home, snapshot, digest, doc.sessions);
    if (held.size > 0) return held;
    for (const session of snapshot.sessions) {
      const id = ids.get(session.id)!;
      const conversationId = idFromString<ConversationId>(id)!;
      const written: EntryId[] = [];
      for (const entry of histories.get(session.id)!) {
        if (entry.type === "compaction") {
          const head = written[entry.firstKept];
          const summary = {
            role: "user" as const,
            content: [{ type: "text" as const, text: summaryText(entry.summary) }],
            timestamp: entry.at,
          };
          written.push(
            (
              await tx.appendEntry(CompactionEntry, conversationId, {
                data: { reason: entry.reason },
                model: [summary],
                head: head ?? "self",
              })
            ).id,
          );
        } else {
          written.push((await tx.appendEntry(HistoryRecord, conversationId, recordOf(entry))).id);
        }
      }
      const imported = await tx.doc(ImportedDoc, conversationId);
      imported.spent = session.ownUsage;
      for (const { requestId, title, outcome } of session.submissions) {
        // A carried submission gets an id that names no pi-durable submission, so the two never meet.
        imported.submissions.push({
          requestId,
          submissionId: crypto.randomUUID(),
          ...(title !== undefined && { title }),
          outcome,
        });
      }
      const { tools, requiresApproval: rule, budget } = session.settings;
      const parent = session.parent === undefined ? undefined : ids.get(session.parent.sessionId);
      doc.sessions[id] = {
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.title !== undefined && { title: session.title }),
        ...(session.firstMessage !== undefined && { firstMessage: session.firstMessage }),
        ...(session.metadata !== undefined && { metadata: session.metadata }),
        ...(rule !== undefined && { requiresApproval: rule }),
        ...(tools !== undefined && { tools }),
        ...(budget !== undefined && { budget }),
        ...(session.requestId !== undefined && { requestId: session.requestId }),
        ...(session.agent !== undefined && { agent: session.agent }),
        ...(parent !== undefined && { parent: { sessionId: parent, toolCallId: session.parent!.toolCallId } }),
        imported: { from: session.id, snapshot: digest },
      };
      if (tools !== undefined) doc.agentTools = opened.toolNames();
    }
    const kept = new Set([...ids.values()].map(Number));
    doc.erasing = doc.erasing.filter((id) => !kept.has(id));
    return ids;
  }, context);
  await opened.readSessions();
  return resultOf(landed);
}
