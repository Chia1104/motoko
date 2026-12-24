import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { AgentDoc, AssistantEntry, CompactionEntry, configure, ToolResultEntry } from "@earendil-works/pi-durable";
import type { Conversation, ConversationId, Cursor, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";

import {
  carriedRules,
  heldSessions,
  InvalidRequestError,
  prepareSnapshot,
  SessionUnsettledError,
  snapshotHistory,
  storedHistory,
  storedImageOf,
  summaryText,
  withChildren,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  HistoryEntry,
  ImportResult,
  InputApprovalRule,
  InstanceSnapshot,
  JsonObject,
  PreparedSnapshot,
  ResultPart,
  RuntimeImages,
  SessionSnapshot,
  SnapshotSubmission,
  StorageScope,
  StoredToolSelection,
} from "@chia1104/motoko-core";
import type { ChildSession, MotokoEvent, StoredImage } from "@chia1104/motoko-wire";

import { idFromString } from "../ids.ts";

import { extensionName } from "./bind.ts";
import { historyOfRecord, HistoryRecord, ImportedDoc, recordOf } from "./history.ts";
import { detailsOf, inputContent, inputRuleOf } from "./inputs.ts";
import type { Opened } from "./opened.ts";
import { outcomeOf } from "./outcomes.ts";
import { keySession, SessionsDoc, TitlesDoc } from "./sessions.ts";
import type { SessionRecord } from "./sessions.ts";
import { exportedState, importState } from "./state.ts";
import { AnsweredEntry, ContinueEntry } from "./transcriber.ts";
import type { Transcribed } from "./transcriber.ts";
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
  /** The events a reader from the session's start reads up to its newest commit, each with the entry it came from. */
  transcript(opened: Opened, conversation: Conversation): Promise<Transcribed[]>;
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

/** The time of a history entry, or `undefined` for one that has none of its own. */
function timeOf(entry: HistoryEntry<StoredImage>): number | undefined {
  if (entry.type === "assistant") return entry.message.timestamp;
  return "at" in entry ? entry.at : undefined;
}

function metadataOf(entry: EntryRecord): JsonObject | undefined {
  const data = entry.data;
  if (typeof data !== "object" || data === null || Array.isArray(data) || !("metadata" in data)) return undefined;
  const { metadata } = data;
  // SAFETY: `submit` keeps an input's metadata as the JSON object the app gave.
  return typeof metadata === "object" && metadata !== null ? (metadata as JsonObject) : undefined;
}

/** The context the runtime kept with an input after its own content: what the model reads that the stream hides. */
function contextOf(entry: EntryRecord): string[] {
  const [message] = entry.model ?? [];
  if (message?.role !== "user" || typeof message.content === "string") return [];
  const own = inputContent(entry.data, message.content);
  return message.content.slice(own.length).flatMap((part) => (part.type === "text" ? [part.text] : []));
}

/** The message of a call's result an entry holds, when it holds the result of the call `toolCallId`. */
function resultOf(entry: EntryRecord | undefined, toolCallId: string): ToolResultMessage | undefined {
  if (entry === undefined || !ToolResultEntry.is(entry)) return undefined;
  const [message] = entry.model ?? [];
  return message?.role === "toolResult" && message.toolCallId === toolCallId ? message : undefined;
}

const partOf = (part: ToolResultMessage["content"][number]): ResultPart<StoredImage> =>
  part.type === "text" ? { type: "text", text: part.text } : { type: "image", ...storedImageOf(part) };

/**
 * The child sessions a delegate's call made, by the task that ran the call and wrote its result, which owns them: none
 * for any other call. A model may give two calls one id, but each runs in a task of its own.
 */
type MadeBy = (taskId: number | undefined) => readonly ChildSession[];

/**
 * A session's history, from the entries it committed, in order: what the model read comes from each entry, and what
 * the stream showed of it, such as how a call ended or a run's end, from the events the entry showed, without how
 * pi-durable ran it. An entry an import carried is the history entry it holds, and one that shows no event still holds
 * what the model read, as a continue's answer does. What the session's state showed after its newest entry, such as
 * the end of a run that failed, comes last.
 */
function historyOf(
  transcribed: readonly Transcribed[],
  entries: readonly EntryRecord[],
  madeBy: MadeBy,
): HistoryEntry<StoredImage>[] {
  const shown = new Map<number | undefined, MotokoEvent[]>();
  for (const { event, from } of transcribed) {
    const events = shown.get(from);
    if (events === undefined) shown.set(from, [event]);
    else events.push(event);
  }
  const history: HistoryEntry<StoredImage>[] = [];
  // The entry behind each history entry, by which a compaction's first kept entry is found.
  const sources: number[] = [];
  const keep = (entry: HistoryEntry<StoredImage>, source: number) => {
    history.push(entry);
    sources.push(source);
  };
  // The stream gives a `continue` and a run's end no time: they take the time of the newest entry before or after.
  let at = 0;
  // A run the input that comes next starts, or the entry of a continue that started one and the answer it gave the
  // model, until its time is known.
  let opening = false;
  let continued: number | undefined;
  let continuedRule: InputApprovalRule | undefined;
  let answered: AssistantMessage | undefined;
  const begin = (when: number) => {
    if (continued !== undefined) {
      const rule = continuedRule;
      keep(
        { type: "continue", at: when, ...(answered && { answered }), ...(rule && { requiresApproval: rule }) },
        continued,
      );
    }
    continued = undefined;
    continuedRule = undefined;
    answered = undefined;
  };
  const asked = new Set<string>();
  // The model's calls, whose `autoApprove` decisions a history keeps, though no question came before them.
  const started = new Set<string>();
  const read = (event: MotokoEvent, entry: EntryRecord | undefined) => {
    const source = entry?.id ?? sources.at(-1) ?? 0;
    switch (event.type) {
      case "run:start":
        if (entry !== undefined && ContinueEntry.is(entry)) {
          continued = entry.id;
          continuedRule = inputRuleOf(entry.data);
        } else opening = true;
        break;
      case "user": {
        if (entry === undefined) break;
        at = event.at ?? at;
        begin(at);
        const metadata = metadataOf(entry);
        const details = detailsOf(entry.data);
        const rule = inputRuleOf(entry.data);
        const context = contextOf(entry);
        keep(
          {
            type: "user",
            text: event.text,
            ...(event.images !== undefined && event.images.length > 0 && { images: event.images }),
            at,
            ...(!opening && { joined: event.steer === true ? "round" : "start" }),
            ...(metadata !== undefined && { metadata }),
            ...(details !== undefined && { details }),
            ...(rule !== undefined && { requiresApproval: rule }),
            ...(context.length > 0 && { context }),
          },
          source,
        );
        opening = false;
        break;
      }
      case "assistant:end": {
        const [message] = entry !== undefined && AssistantEntry.is(entry) ? (entry.model ?? []) : [];
        if (message?.role !== "assistant") break;
        at = message.timestamp;
        begin(at);
        keep({ type: "assistant", message }, source);
        break;
      }
      case "approval:request":
        if (event.parentToolCallId !== undefined) break;
        asked.add(event.toolCallId);
        keep(
          {
            type: "approval",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            tier: event.tier,
            // SAFETY: the arguments of a call of the model's, which the gate hands on as they are.
            args: event.args as never,
          },
          source,
        );
        break;
      case "tool:start":
        started.add(event.toolCallId);
        break;
      case "approval:resolved":
        if (!asked.has(event.toolCallId) && !(event.auto === true && started.has(event.toolCallId))) break;
        keep(
          {
            type: "decision",
            toolCallId: event.toolCallId,
            approved: event.approved,
            ...(event.comment !== undefined && { comment: event.comment }),
            ...(event.auto === true && { auto: true as const }),
          },
          source,
        );
        break;
      case "tool:end": {
        const result = resultOf(entry, event.toolCallId);
        const children = result === undefined ? [] : madeBy(entry?.byTaskId);
        if (children.length > 0) keep({ type: "delegate", toolCallId: event.toolCallId, children }, source);
        at = result?.timestamp ?? at;
        keep(
          {
            type: "result",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status: event.status,
            // A call the run's end cut off has no result of its own.
            content: result === undefined ? [{ type: "text", text: event.error ?? "" }] : result.content.map(partOf),
            // SAFETY: a call's details are JSON, which its tool returned.
            ...(event.details !== undefined && { details: event.details as never }),
            at,
          },
          source,
        );
        break;
      }
      case "session:compacted": {
        if (entry === undefined || !CompactionEntry.is(entry)) break;
        const head = entry.head ?? entry.id;
        const firstKept = sources.findIndex((id) => id >= head);
        at = event.at ?? at;
        keep(
          {
            type: "compaction",
            summary: event.summary,
            firstKept: firstKept === -1 ? history.length : firstKept,
            reason: entry.data.reason,
            at,
          },
          entry.id,
        );
        break;
      }
      case "run:end":
        begin(at);
        opening = false;
        keep(
          {
            type: "end",
            reason: event.reason,
            ...(event.code !== undefined && { code: event.code }),
            ...(event.error !== undefined && { error: event.error }),
            at,
          },
          source,
        );
        break;
      default:
        break;
    }
  };
  for (const entry of entries) {
    if (HistoryRecord.is(entry)) {
      const carried = historyOfRecord(entry);
      at = timeOf(carried) ?? at;
      keep(carried, entry.id);
    } else if (AnsweredEntry.is(entry)) {
      // The answer a continue gave the model shows no event, and its time is the continue's.
      const [message] = entry.model ?? [];
      if (continued !== undefined && message?.role === "assistant") {
        answered = message;
        at = message.timestamp;
      }
    } else {
      for (const event of shown.get(entry.id) ?? []) read(event, entry);
    }
  }
  for (const event of shown.get(undefined) ?? []) read(event, undefined);
  return history;
}

/** The conversations a conversation's tasks own, by the task that owns each: the child sessions its delegates made. */
async function childrenByTask(opened: Opened, conversationId: ConversationId): Promise<Map<number, string[]>> {
  const owned = new Map<number, string[]>();
  let cursor: Cursor | undefined;
  do {
    const query = { ownerConversationId: conversationId };
    const { items, next } = await opened.storage.scanConversations(query, PAGE, cursor, context);
    for (const { id, owner } of items) {
      if (owner !== undefined) owned.set(owner.taskId, [...(owned.get(owner.taskId) ?? []), String(id)]);
    }
    cursor = next;
  } while (cursor !== undefined);
  return owned;
}

/**
 * The submissions a session admitted, settled each, with those an import carried. Throws `SessionUnsettledError` for
 * one that has not settled, as one admitted since the export found the instance settled: its run is not waited for.
 */
async function submissionsOf(
  opened: Opened,
  conversation: Conversation,
  agent: AgentDefinition,
): Promise<SnapshotSubmission[]> {
  const { harness, storage } = opened;
  const out: SnapshotSubmission[] = [];
  const carried = await harness.snapshot(ImportedDoc, conversation.id, context);
  for (const { requestId, title, ask, outcome } of carried?.submissions ?? []) {
    // SAFETY: a JSON copy, as a document is pi-durable's proxy.
    const settled = JSON.parse(JSON.stringify(outcome)) as SnapshotSubmission["outcome"];
    out.push({ requestId, ...(title !== undefined && { title }), ...(ask === true && { ask }), outcome: settled });
  }
  const titles = (await harness.snapshot(TitlesDoc, conversation.id, context))?.titles ?? {};
  let cursor: Cursor | undefined;
  do {
    const { items, next } = await storage.scanSubmissions({ conversationId: conversation.id }, PAGE, cursor, context);
    for (const item of items) {
      if (item.requestId === undefined || item.type === "write") continue;
      if (item.status !== "done" && item.status !== "unanswered") {
        const waiting = item.status === "queued" ? "an input waits for a run" : "a run is going on";
        throw new SessionUnsettledError(String(conversation.id), waiting);
      }
      const outcome = await outcomeOf(harness, conversation, agent, item);
      // A `submit` returns the title the session had as it admitted the input, which a continue and an ask do not.
      const title = titles[String(item.id)];
      // An ask's submission notifies its courier as it settles.
      const ask = item.notify !== undefined;
      out.push({ requestId: item.requestId, ...(title !== undefined && { title }), ...(ask && { ask }), outcome });
    }
    cursor = next;
  } while (cursor !== undefined);
  return out.sort((a, b) => (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
}

/** What `export` gives of a session the instance holds, among the instance's `sessions`. */
async function sessionOf(
  home: SnapshotHome,
  opened: Opened,
  id: string,
  sessions: Readonly<Record<string, SessionRecord>>,
): Promise<SessionSnapshot> {
  const { harness } = opened;
  const record = sessions[id]!;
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
  const owned = await childrenByTask(opened, conversation.id);
  // Ids go up, so a call's children come in the order it made them, which is its tasks'.
  const madeBy: MadeBy = (taskId) =>
    ((taskId === undefined ? undefined : owned.get(taskId)) ?? [])
      .toSorted((a, b) => Number(a) - Number(b))
      .flatMap((sessionId) => {
        const child = sessions[sessionId];
        return child?.agent === undefined
          ? []
          : [{ key: child.parent?.key ?? child.agent, sessionId, agent: child.agent }];
      });
  const transcribed = await home.transcript(opened, conversation);
  const states = await exportedState(harness, conversation.id, context);
  return {
    id,
    ...(record.parent !== undefined && {
      parent: { sessionId: record.parent.sessionId, toolCallId: record.parent.toolCallId },
    }),
    ...(record.agent !== undefined && { agent: record.agent }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.title !== undefined && { title: record.title }),
    ...(record.firstMessage !== undefined && { firstMessage: record.firstMessage }),
    // SAFETY: the runtime checked the metadata was a JSON object. A JSON copy, as a document is pi-durable's proxy.
    ...(record.metadata !== undefined && { metadata: JSON.parse(JSON.stringify(record.metadata)) as JsonObject }),
    ...(states !== undefined && { state: states }),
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
    history: await snapshotHistory(
      home.images,
      home.scope,
      historyOf(transcribed, await entriesOf(conversation), madeBy),
    ),
    // A child session's one submission is its delegate's, by a requestId of the runtime's own, which stays behind.
    submissions: record.parent === undefined ? await submissionsOf(opened, conversation, agent) : [],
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
  for (const id of ids) out.push(await sessionOf(home, opened, id, sessions));
  return {
    format: "motoko.instance",
    version: 1,
    scope: { kind: home.scope.kind, name: home.scope.name },
    exportedAt: Date.now(),
    sessions: out,
  };
}

/**
 * Writes a history as a conversation's entries: a compaction as pi-durable's own, which the model's context starts at,
 * and every other entry as the record of it, which the model and the transcriber read as they read the entry.
 */
async function appendHistory(tx: Tx, conversationId: ConversationId, history: readonly HistoryEntry<StoredImage>[]) {
  const written: EntryId[] = [];
  for (const entry of history) {
    const { id } =
      entry.type === "compaction"
        ? await tx.appendEntry(CompactionEntry, conversationId, {
            data: { reason: entry.reason },
            model: [
              { role: "user", content: [{ type: "text", text: summaryText(entry.summary) }], timestamp: entry.at },
            ],
            head: written[entry.firstKept] ?? "self",
          })
        : await tx.appendEntry(HistoryRecord, conversationId, recordOf(entry));
    written.push(id);
  }
}

const heldOf = (home: SnapshotHome, prepared: PreparedSnapshot, sessions: Readonly<Record<string, SessionRecord>>) =>
  heldSessions(
    home.scope,
    prepared,
    Object.entries(sessions).map(([id, { imported }]) => ({ id, imported })),
  );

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
  // Every session's agent is found before anything is written.
  const prepared = await prepareSnapshot(value, home.agent);
  const { snapshot, digest, agents } = prepared;
  const { harness } = opened;
  const resultOf = (ids: ReadonlyMap<string, string>): ImportResult => ({ sessionIds: Object.fromEntries(ids) });
  // A snapshot without sessions writes nothing, and an instance that holds a session still refuses it.
  if (snapshot.sessions.length === 0) {
    return resultOf(heldOf(home, prepared, (await opened.readSessions())?.sessions ?? {}));
  }
  const made = await harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    const held = heldOf(home, prepared, doc.sessions);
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
      await keySession(tx, id);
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
    histories.set(session.id, await storedHistory(home.images, home.scope, id, withChildren(session.history, ids)));
  }
  const landed = await harness.commit(async (tx) => {
    const doc = await tx.doc(SessionsDoc);
    // An import of this snapshot that raced this one wrote first.
    const held = heldOf(home, prepared, doc.sessions);
    if (held.size > 0) return held;
    for (const session of snapshot.sessions) {
      const id = ids.get(session.id)!;
      const conversationId = idFromString<ConversationId>(id)!;
      await appendHistory(tx, conversationId, histories.get(session.id)!);
      const imported = await tx.doc(ImportedDoc, conversationId);
      imported.spent = session.ownUsage;
      for (const { requestId, title, ask, outcome } of session.submissions) {
        // A carried submission gets an id that names no pi-durable submission, so the two never meet.
        imported.submissions.push({
          requestId,
          submissionId: crypto.randomUUID(),
          ...(title !== undefined && { title }),
          ...(ask === true && { ask }),
          outcome,
        });
      }
      if (session.state !== undefined) await importState(tx, conversationId, session.state);
      const { tools, requiresApproval: rule, budget } = session.settings;
      const parent = session.parent === undefined ? undefined : ids.get(session.parent.sessionId);
      const carried = carriedRules(session.history).at(-1);
      doc.sessions[id] = {
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.title !== undefined && { title: session.title }),
        ...(session.firstMessage !== undefined && { firstMessage: session.firstMessage }),
        ...(session.metadata !== undefined && { metadata: session.metadata }),
        ...(rule !== undefined && { requiresApproval: rule }),
        ...(carried !== undefined && { inputRules: true, continued: { add: [...carried.add] } }),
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
