import type { AssistantMessage, Message, ModelThinkingLevel, ToolCall, UserMessage } from "@earendil-works/pi-ai";
import * as z from "zod";

import {
  compactionReasonSchema,
  IMAGE_TYPES,
  imageSchema,
  runEndReasonSchema,
  spentSchema,
  toolEndStatusSchema,
} from "@chia1104/motoko-wire";
import type {
  CompactionReason,
  Image,
  MotokoEvent,
  RunEndReason,
  Spent,
  StoredImage,
  ToolEndStatus,
} from "@chia1104/motoko-wire";

import { agentsOf } from "./agent.ts";
import type { AgentDefinition, ModelRef } from "./agent.ts";
import { summaryText } from "./compaction.ts";
import { InvalidRequestError } from "./errors.ts";
import { imageContentOf, sha256, storeImages } from "./images.ts";
import type { RuntimeImages } from "./images.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import type { StorageScope } from "./scope.ts";
import type { SessionBudget, SubmissionOutcome } from "./session.ts";
import { refusedTitle } from "./settings.ts";
import type { StoredApprovalRule, StoredToolSelection } from "./settings.ts";

/**
 * An image the runtime a snapshot came from no longer held, as its app deleted it: its type, and the SHA-256 of its
 * bytes in hex. The runtime that imports it keeps a reference that names those bytes, so the model reads that an image
 * was there, as it did before the move.
 */
export interface MissingImage {
  readonly mimeType: Image["mimeType"];
  readonly missing: string;
}

/** An image as a snapshot carries it: by its bytes, or as one the runtime it came from no longer held. */
export type SnapshotImage = Image | MissingImage;

/**
 * One step of a session's history, as a snapshot carries it from one runtime to another: what the model read and what
 * its stream showed, without how the runtime that ran it worked. `I` is how it holds an image: as a snapshot carries it,
 * or as a runtime keeps it, by reference with an image store.
 */
export type HistoryEntry<I extends StoredImage | MissingImage = SnapshotImage> =
  | {
      readonly type: "user";
      readonly text: string;
      /** The images submitted with the text, which the model reads before it. */
      readonly images?: readonly I[];
      readonly at: number;
      /**
       * How it joined the run going on: with the input the run started at, or after one of the run's tool rounds, as a
       * steer. Absent for the input a run started at.
       */
      readonly joined?: "start" | "round";
      /** The app's, from `submit`. */
      readonly metadata?: JsonObject;
    }
  /** A run started on the context as it was, by `continue`. */
  | { readonly type: "continue"; readonly at: number }
  /** A reply of the model, as pi-ai returned it. */
  | { readonly type: "assistant"; readonly message: AssistantMessage }
  /** A call waited for an operator's decision, with the arguments it runs with once approved. */
  | {
      readonly type: "approval";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly tier: string;
      readonly args: ToolCall["arguments"];
    }
  | { readonly type: "decision"; readonly toolCallId: string; readonly approved: boolean; readonly comment?: string }
  /** A delegate's call made its child session, which runs `agent`. */
  | { readonly type: "delegate"; readonly toolCallId: string; readonly sessionId: string; readonly agent: string }
  /** How a call ended, and the text and images the model read for it, in order. */
  | {
      readonly type: "result";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly status: ToolEndStatus;
      readonly content: readonly ResultPart<I>[];
      readonly details?: JsonValue;
      readonly at: number;
    }
  /**
   * A summary took the place of the entries before `firstKept`, the index in the history of the first entry the model
   * still read after it.
   */
  | {
      readonly type: "compaction";
      readonly summary: string;
      readonly firstKept: number;
      readonly reason: CompactionReason;
      readonly at: number;
    }
  | {
      readonly type: "end";
      readonly reason: RunEndReason;
      readonly code?: string;
      readonly error?: string;
      readonly at: number;
    };

/** A part of what the model read for a call: text, or an image. */
export type ResultPart<I extends StoredImage | MissingImage = SnapshotImage> =
  | { readonly type: "text"; readonly text: string }
  | ({ readonly type: "image" } & I);

/**
 * What a session runs with, as it stores it: a field it never set is absent, so it keeps following its runtime's
 * default.
 */
export interface SnapshotSettings {
  readonly model: ModelRef;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly maxTurns?: number;
  readonly tools?: StoredToolSelection;
  readonly requiresApproval?: StoredApprovalRule;
  readonly budget?: SessionBudget;
}

/**
 * A `submit` or `continue` a session admitted, by the `requestId` the app gave it: the title it returned, and how its
 * input settled. Its submission id was its runtime's, and the runtime that imports it gives it one of its own.
 */
export interface SnapshotSubmission {
  readonly requestId: string;
  readonly title?: string;
  readonly outcome: SubmissionOutcome;
}

export interface SessionSnapshot {
  /** Its id in the runtime it came from. A runtime that imports it gives it an id of its own. */
  readonly id: string;
  /** The session and the delegate's call that own a child session, by their ids in the runtime it came from. */
  readonly parent?: { readonly sessionId: string; readonly toolCallId: string };
  /** The kind of the sub-agent a child session runs. */
  readonly agent?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The name `rename` gave it. */
  readonly title?: string;
  /** The start of its first message, its title until it is renamed. */
  readonly firstMessage?: string;
  readonly metadata?: JsonObject;
  /** The `requestId` that created it. A child session has none: its delegate's call made it. */
  readonly requestId?: string;
  readonly settings: SnapshotSettings;
  readonly history: readonly HistoryEntry[];
  readonly submissions: readonly SnapshotSubmission[];
  /** What its own model requests spent, without its child sessions'. */
  readonly ownUsage: Spent;
}

/**
 * An instance's sessions as `export` gives them and an instance's `import` takes them, in any runtime: the scope it
 * was exported from, and its sessions oldest first, each child after the session that owns it. It is JSON.
 */
export interface InstanceSnapshot {
  readonly format: "motoko.instance";
  readonly version: 1;
  /** The instance it was exported from. One that imports it is of the same agent, and may have another name. */
  readonly scope: StorageScope;
  /** Milliseconds since the epoch. */
  readonly exportedAt: number;
  readonly sessions: readonly SessionSnapshot[];
}

/** What `import` made: the id each session has now, by its id in the snapshot. */
export interface ImportResult {
  readonly sessionIds: Readonly<Record<string, string>>;
}

/** Whether `value` is JSON as `JSON.parse` gives it: finite numbers, and plain arrays and objects of JSON. */
function isJson(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  if (typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.values(value).every(isJson);
}

// Checked and kept as it is, not rebuilt key by key, which would drop an own key `__proto__` as it set it.
const json = z.custom<JsonValue>(isJson, "Not JSON");
const jsonObject = z.custom<JsonObject>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value) && isJson(value),
  "Not a JSON object",
);
const modelRef = z.strictObject({ provider: z.string(), modelId: z.string() });

// A reply is pi-ai's, which the runtime hands back to pi-ai as it was, so what Motoko reads of it is checked: its
// text, thinking and calls, how it stopped, and what it used. Its other fields pass as they are.
const assistantMessage = z.looseObject({
  role: z.literal("assistant"),
  content: z.array(
    z.discriminatedUnion("type", [
      z.looseObject({ type: z.literal("text"), text: z.string() }),
      z.looseObject({ type: z.literal("thinking"), thinking: z.string() }),
      z.looseObject({ type: z.literal("toolCall"), id: z.string(), name: z.string(), arguments: jsonObject }),
    ]),
  ),
  usage: z.looseObject({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    cost: z.looseObject({ total: z.number() }).optional(),
  }),
  stopReason: z.string(),
  errorMessage: z.string().optional(),
  timestamp: z.number(),
});

const missingImage = z.strictObject({ mimeType: z.enum(IMAGE_TYPES), missing: z.string().regex(/^[0-9a-f]{64}$/) });
const carriedImage = z.union([imageSchema.strict(), missingImage]);

// A title as `rename` takes one, which the start of a first message is too.
const title = z.string().refine((value) => refusedTitle(value) === undefined, "Not a title");

const historyEntry = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("user"),
    text: z.string(),
    images: z.array(carriedImage).optional(),
    at: z.number(),
    joined: z.enum(["start", "round"]).optional(),
    metadata: jsonObject.optional(),
  }),
  z.strictObject({ type: z.literal("continue"), at: z.number() }),
  z.strictObject({ type: z.literal("assistant"), message: assistantMessage }),
  z.strictObject({
    type: z.literal("approval"),
    toolCallId: z.string(),
    toolName: z.string(),
    tier: z.string(),
    args: jsonObject,
  }),
  z.strictObject({
    type: z.literal("decision"),
    toolCallId: z.string(),
    approved: z.boolean(),
    comment: z.string().optional(),
  }),
  z.strictObject({ type: z.literal("delegate"), toolCallId: z.string(), sessionId: z.string(), agent: z.string() }),
  z.strictObject({
    type: z.literal("result"),
    toolCallId: z.string(),
    toolName: z.string(),
    status: toolEndStatusSchema,
    content: z.array(
      z.union([
        z.strictObject({ type: z.literal("text"), text: z.string() }),
        imageSchema.extend({ type: z.literal("image") }).strict(),
        missingImage.extend({ type: z.literal("image") }).strict(),
      ]),
    ),
    details: json.optional(),
    at: z.number(),
  }),
  z.strictObject({
    type: z.literal("compaction"),
    summary: z.string(),
    firstKept: z.int().nonnegative(),
    reason: compactionReasonSchema,
    at: z.number(),
  }),
  z.strictObject({
    type: z.literal("end"),
    reason: runEndReasonSchema,
    code: z.string().optional(),
    error: z.string().optional(),
    at: z.number(),
  }),
]);

const outcome = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("answered"), text: z.string(), data: json.optional() }),
  z.strictObject({
    status: z.literal("unanswered"),
    reason: z.enum(["aborted", "error", "interrupted", "withdrawn"]),
    code: z.string().optional(),
    error: z.string().optional(),
  }),
]);

const sessionSnapshot = z.strictObject({
  id: z.string().min(1),
  parent: z.strictObject({ sessionId: z.string(), toolCallId: z.string() }).optional(),
  agent: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  title: title.optional(),
  firstMessage: title.optional(),
  metadata: jsonObject.optional(),
  requestId: z.string().optional(),
  settings: z.strictObject({
    model: modelRef,
    thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
    maxTurns: z.int().positive().optional(),
    tools: z.union([z.array(z.string()), z.strictObject({ remove: z.array(z.string()) })]).optional(),
    requiresApproval: z
      .union([
        z.array(z.string()),
        z.strictObject({ add: z.array(z.string()).optional(), remove: z.array(z.string()).optional() }),
      ])
      .optional(),
    budget: z
      .strictObject({ maxCost: z.number().min(0).optional(), maxTokens: z.number().min(0).optional() })
      .optional(),
  }),
  history: z.array(historyEntry),
  submissions: z.array(
    z.strictObject({
      requestId: z.string(),
      title: title.optional(),
      outcome,
    }),
  ),
  ownUsage: spentSchema,
});

const instanceSnapshot = z.strictObject({
  format: z.literal("motoko.instance"),
  version: z.literal(1),
  scope: z.strictObject({ kind: z.string(), name: z.string() }),
  exportedAt: z.number(),
  sessions: z.array(sessionSnapshot),
});

/**
 * The snapshot `value` is, checked as an import takes it. Throws `InvalidRequestError` for anything else: a value that
 * is not a snapshot of this format and version, a session that names a parent that comes after it or not at all, a
 * root session that names an agent or a child session that names none or a `requestId`, two sessions created with one
 * `requestId`, a session that admitted one `requestId` twice, a title `rename` would refuse, a reply without what a
 * runtime reads of it, a history with a run that has not ended, a compaction that keeps an entry past the end of its
 * history, or a delegate whose child the snapshot lacks or names another call, session or agent.
 *
 * It is a copy of `value` as JSON, every key of its metadata and of a call's details kept, so nothing that changes
 * `value` afterwards changes what an import digests and writes.
 *
 * A history must end settled because a runtime reads its next step from it: a run that has not ended would go on with
 * the next input, and run whatever calls and decisions it holds.
 */
export function parseSnapshot(value: unknown): InstanceSnapshot {
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(value));
  } catch {
    throw new InvalidRequestError("Not an instance snapshot: it is not JSON");
  }
  const parsed = instanceSnapshot.safeParse(copy);
  if (!parsed.success) throw new InvalidRequestError(`Not an instance snapshot: ${z.prettifyError(parsed.error)}`);
  // SAFETY: the schema checks every field Motoko reads; a reply's other fields are pi-ai's, passed back as they were.
  const snapshot = parsed.data as unknown as InstanceSnapshot;
  const seen = new Set<string>();
  const requests = new Set<string>();
  for (const session of snapshot.sessions) {
    if (seen.has(session.id)) throw new InvalidRequestError(`The snapshot holds session ${session.id} twice`);
    if (session.parent !== undefined && !seen.has(session.parent.sessionId)) {
      throw new InvalidRequestError(`Session ${session.id} comes before the session that owns it`);
    }
    if ((session.parent === undefined) !== (session.agent === undefined)) {
      throw new InvalidRequestError(
        session.parent === undefined
          ? `Root session ${session.id} names an agent, but runs the instance's own`
          : `Child session ${session.id} names no agent`,
      );
    }
    seen.add(session.id);
    // A `createSession` retried with it would get the child, which no `listSessions` shows.
    if (session.parent !== undefined && session.requestId !== undefined) {
      throw new InvalidRequestError(`Child session ${session.id} names a requestId, but its delegate's call made it`);
    }
    if (session.requestId !== undefined) {
      if (requests.has(session.requestId)) {
        throw new InvalidRequestError(`Two sessions of the snapshot were created with requestId ${session.requestId}`);
      }
      requests.add(session.requestId);
    }
    const submitted = new Set<string>();
    for (const { requestId } of session.submissions) {
      if (submitted.has(requestId)) {
        throw new InvalidRequestError(`Session ${session.id} admitted requestId ${requestId} twice`);
      }
      submitted.add(requestId);
    }
    session.history.forEach((entry, index) => {
      if (entry.type === "compaction" && entry.firstKept > index) {
        throw new InvalidRequestError(`A compaction of session ${session.id} keeps an entry after itself`);
      }
    });
    const ended = session.history.findLastIndex((entry) => entry.type === "end");
    if (session.history.slice(ended + 1).some((entry) => entry.type !== "compaction")) {
      throw new InvalidRequestError(`Session ${session.id} has a run that has not ended`);
    }
  }
  const byId = new Map(snapshot.sessions.map((session) => [session.id, session]));
  for (const session of snapshot.sessions) {
    for (const entry of session.history) {
      if (entry.type !== "delegate") continue;
      const child = byId.get(entry.sessionId);
      if (child === undefined) {
        throw new InvalidRequestError(`Session ${session.id} names child session ${entry.sessionId}, which it lacks`);
      }
      if (
        child.parent?.sessionId !== session.id ||
        child.parent.toolCallId !== entry.toolCallId ||
        child.agent !== entry.agent
      ) {
        throw new InvalidRequestError(`Child session ${child.id} is not the one its delegate's call made`);
      }
    }
  }
  return snapshot;
}

/** `value` as JSON with every object's keys in code unit order, so equal values encode to equal text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * What identifies a snapshot to an import: the SHA-256, in hex, of its scope and sessions as canonical JSON. Two exports
 * of an instance that did not change between them have one digest, whenever they were made. An import keeps it with
 * every session it makes, so it tells the same snapshot run again from another.
 */
function snapshotDigest(snapshot: InstanceSnapshot): Promise<string> {
  return sha256(canonicalJson({ scope: snapshot.scope, sessions: snapshot.sessions }));
}

/**
 * The agent each session of `snapshot` runs, by its id, in an instance of `agent`: a root session runs `agent`, and a
 * child session the sub-agent it names. Throws `InvalidRequestError` for a child session of an agent that is not
 * `agent`'s or its sub-agents', so an import runs no agent but the instance's own.
 */
function snapshotAgents(snapshot: InstanceSnapshot, agent: AgentDefinition): Map<string, AgentDefinition> {
  const own = agentsOf([agent]);
  return new Map(
    snapshot.sessions.map((session) => {
      if (session.agent === undefined) return [session.id, agent];
      const sub = own.get(session.agent);
      if (sub === undefined) {
        throw new InvalidRequestError(
          `Session ${session.id} runs \`${session.agent}\`, which is not an agent of \`${agent.kind}\``,
        );
      }
      return [session.id, sub];
    }),
  );
}

/** A snapshot an import checked, with what the import goes by. */
export interface PreparedSnapshot {
  readonly snapshot: InstanceSnapshot;
  /** What identifies the snapshot to the instance that imports it (`heldSessions`). */
  readonly digest: string;
  /** The agent each session runs in the instance, by the session's id in the snapshot. */
  readonly agents: ReadonlyMap<string, AgentDefinition>;
}

/**
 * The snapshot `value` is, checked for an import into an instance of `agent`, before the import reads or writes
 * anything. Throws `InvalidRequestError` for what `parseSnapshot` refuses, for a snapshot of an instance of another
 * kind of agent, and for a child session of an agent that is not `agent`'s or its sub-agents'. The instance it came
 * from may have another name.
 */
export async function prepareSnapshot(value: unknown, agent: AgentDefinition): Promise<PreparedSnapshot> {
  const snapshot = parseSnapshot(value);
  if (snapshot.scope.kind !== agent.kind) {
    throw new InvalidRequestError(
      `The snapshot is of an instance of \`${snapshot.scope.kind}\`, not of \`${agent.kind}\``,
    );
  }
  return { snapshot, digest: await snapshotDigest(snapshot), agents: snapshotAgents(snapshot, agent) };
}

/**
 * The ids of the sessions the instance of `scope` holds, by their ids in `snapshot`, when it holds every session of
 * that snapshot and no other: an import of it landed already. None when the instance holds no session. `sessions` are
 * the instance's, each with what the import that made it kept of it: its id in the snapshot, and the snapshot's
 * digest. Throws `InvalidRequestError` for an instance that holds a session the snapshot did not make, another
 * snapshot's included, and for one that holds some of the snapshot's sessions without the rest, which a delete took.
 */
export function heldSessions(
  scope: StorageScope,
  { snapshot, digest }: PreparedSnapshot,
  sessions: Iterable<{
    readonly id: string;
    readonly imported?: { readonly from: string; readonly snapshot: string } | undefined;
  }>,
): Map<string, string> {
  const instance = `${scope.kind}/${scope.name}`;
  const own = new Set(snapshot.sessions.map(({ id }) => id));
  const held = new Map<string, string>();
  for (const { id, imported } of sessions) {
    if (imported === undefined || !own.has(imported.from)) {
      throw new InvalidRequestError(`Instance ${instance} holds session ${id}, which the snapshot did not make`);
    }
    if (imported.snapshot !== digest) {
      throw new InvalidRequestError(`Instance ${instance} holds the sessions of another snapshot`);
    }
    held.set(imported.from, id);
  }
  if (held.size > 0 && held.size < own.size) {
    throw new InvalidRequestError(`Instance ${instance} holds only some of the snapshot's sessions`);
  }
  return held;
}

/**
 * An image a runtime keeps as a snapshot carries it: by its bytes, or as missing when the image store no longer holds
 * the object its reference names. A read that fails rejects with `ImageStoreError`, so an export gives no image up for
 * a store that is down.
 */
export async function snapshotImage(
  images: RuntimeImages | undefined,
  scope: StorageScope,
  image: StoredImage,
): Promise<SnapshotImage> {
  if ("data" in image) return image;
  const data = await images?.reader.read(scope, image.ref);
  if (data !== undefined) return { mimeType: image.mimeType, data };
  return { mimeType: image.mimeType, missing: image.ref.slice(image.ref.indexOf("/") + 1) };
}

/**
 * A snapshot's images as a runtime keeps them for the session `owner`, in order: their bytes in the image store, or in
 * the session itself for a runtime without one, and a missing image as a reference that names its bytes, which no
 * object holds, so the model reads that an image was there.
 */
export async function keptImages(
  images: RuntimeImages | undefined,
  scope: StorageScope,
  owner: string,
  carried: readonly SnapshotImage[],
): Promise<StoredImage[]> {
  const held = carried.filter((image): image is Image => "data" in image);
  const stored = images === undefined || held.length === 0 ? held : await storeImages(images, scope, owner, held);
  const ownerKey = carried.length > held.length ? await sha256(owner) : "";
  let next = 0;
  return carried.map((image): StoredImage =>
    "data" in image ? stored[next++]! : { mimeType: image.mimeType, ref: `${ownerKey}/${image.missing}` },
  );
}

const callsOf = (message: AssistantMessage): ToolCall[] =>
  message.stopReason === "toolUse" ? message.content.filter((part): part is ToolCall => part.type === "toolCall") : [];

/** An input's images and text as a user message's content: its text alone when it has no images. */
function userContent(text: string, images: readonly StoredImage[]): UserMessage["content"] {
  if (images.length === 0) return text;
  // A provider may refuse an empty text block, so an input of images alone has none.
  return [...images.map(imageContentOf), ...(text === "" ? [] : [{ type: "text" as const, text }])];
}

/**
 * The message a history entry holds for the model, or `undefined` for one that holds none. A reply that failed or was
 * cut off holds its message, which `historyMessages` leaves out.
 */
export function historyMessage(entry: HistoryEntry<StoredImage>): Message | undefined {
  switch (entry.type) {
    case "user":
      return { role: "user", content: userContent(entry.text, entry.images ?? []), timestamp: entry.at };
    case "assistant":
      return entry.message;
    case "result":
      return {
        role: "toolResult",
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        content: entry.content.map((part) => (part.type === "text" ? part : imageContentOf(part))),
        isError: entry.status !== "ok",
        timestamp: entry.at,
      };
    default:
      return undefined;
  }
}

function messagesOfEntry(entry: HistoryEntry<StoredImage>): Message[] {
  const message = historyMessage(entry);
  if (message === undefined) return [];
  // A failed or cut-off reply may hold calls that never ended, which no provider takes back.
  return message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")
    ? []
    : [message];
}

/**
 * What the model read of a history, its newest compaction's summary and the messages of the entries it kept, without
 * the system prompt and tools, which a runtime that imports the history tells the model again.
 */
export function historyMessages(history: readonly HistoryEntry<StoredImage>[]): Message[] {
  const at = history.findLastIndex((entry) => entry.type === "compaction");
  const newest = at === -1 ? undefined : history[at];
  if (newest?.type !== "compaction") return history.flatMap(messagesOfEntry);
  const summary: Message = {
    role: "user",
    content: [{ type: "text", text: summaryText(newest.summary) }],
    timestamp: newest.at,
  };
  return [
    summary,
    ...history.slice(newest.firstKept).flatMap((entry) => (entry.type === "compaction" ? [] : messagesOfEntry(entry))),
  ];
}

const clip = (text: string, max = 500) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * A history with the child sessions it names by the ids `ids` maps them to, as a runtime that imports it gives its
 * sessions ids of its own. A history names a child in its delegate's entry and in the details of that delegate's
 * result, the next result of the delegate's call. The details of any other call are its tool's, and stay as they are
 * whatever they hold.
 */
export function withChildren<I extends StoredImage | MissingImage>(
  history: readonly HistoryEntry<I>[],
  ids: ReadonlyMap<string, string>,
): HistoryEntry<I>[] {
  // The child each delegate's call made, by the call's id, until the call's result.
  const delegated = new Map<string, string>();
  return history.map((entry) => {
    if (entry.type === "delegate") {
      delegated.set(entry.toolCallId, entry.sessionId);
      return { ...entry, sessionId: ids.get(entry.sessionId) ?? entry.sessionId };
    }
    if (entry.type !== "result") return entry;
    const child = delegated.get(entry.toolCallId);
    if (child === undefined) return entry;
    delegated.delete(entry.toolCallId);
    const { details } = entry;
    if (typeof details !== "object" || details === null || Array.isArray(details) || details.sessionId !== child) {
      return entry;
    }
    return { ...entry, details: { ...details, sessionId: ids.get(child) ?? child } };
  });
}

/** The text of a call's result, its text parts on lines of their own. */
export const resultText = (content: readonly ResultPart<StoredImage | MissingImage>[]) =>
  content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

/**
 * The events a history entry shows a session's stream, as any runtime shows them, with `messageId` as the id of the
 * entry that holds it. `describe` gives a tool of the session's agent its label and tier.
 */
export function historyEvents(
  entry: HistoryEntry<StoredImage>,
  messageId: string,
  describe: (toolName: string) => { readonly label: string; readonly tier: string },
): MotokoEvent[] {
  switch (entry.type) {
    case "user":
      return [
        ...(entry.joined === undefined ? [{ type: "run:start" } as const] : []),
        {
          type: "user",
          messageId,
          text: entry.text,
          ...(entry.images !== undefined && { images: [...entry.images] }),
          at: entry.at,
          ...(entry.joined === "round" && { steer: true as const }),
        },
      ];
    case "continue":
      return [{ type: "run:start" }];
    case "assistant": {
      const { message } = entry;
      let text = "";
      let thinking = "";
      for (const part of message.content) {
        if (part.type === "text") text += part.text;
        else if (part.type === "thinking") thinking += part.thinking;
      }
      const { usage } = message;
      return [
        {
          type: "assistant:end",
          messageId,
          text,
          ...(thinking.length > 0 && { thinking }),
          stopReason: message.stopReason,
          ...(message.errorMessage !== undefined && { error: clip(message.errorMessage) }),
          ...(usage !== undefined && {
            usage: {
              input: usage.input,
              output: usage.output,
              cacheRead: usage.cacheRead,
              cacheWrite: usage.cacheWrite,
              ...(usage.cost?.total !== undefined && { cost: usage.cost.total }),
            },
          }),
          at: message.timestamp,
        },
        ...callsOf(message).map((call): MotokoEvent => {
          const { label, tier } = describe(call.name);
          return { type: "tool:start", toolCallId: call.id, toolName: call.name, label, tier, args: call.arguments };
        }),
      ];
    }
    case "approval":
      return [
        {
          type: "approval:request",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          tier: entry.tier,
          args: entry.args,
        },
      ];
    case "decision":
      return [
        {
          type: "approval:resolved",
          toolCallId: entry.toolCallId,
          approved: entry.approved,
          ...(entry.comment !== undefined && { comment: entry.comment }),
        },
      ];
    case "delegate":
      return [
        {
          type: "tool:update",
          toolCallId: entry.toolCallId,
          details: { sessionId: entry.sessionId, agent: entry.agent },
        },
      ];
    case "result":
      return [
        {
          type: "tool:end",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          status: entry.status,
          ...(entry.status === "error" && { error: clip(resultText(entry.content)) }),
          ...(entry.details !== undefined && { details: entry.details }),
        },
      ];
    case "compaction":
      return [{ type: "session:compacted", messageId, summary: entry.summary, at: entry.at }];
    case "end":
      return [
        {
          type: "run:end",
          reason: entry.reason,
          ...(entry.code !== undefined && { code: entry.code }),
          ...(entry.error !== undefined && { error: entry.error }),
        },
      ];
  }
}
