import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import * as z from "zod";

import {
  childSessionSchema,
  compactionReasonSchema,
  IMAGE_TYPES,
  imageSchema,
  runEndReasonSchema,
  spentSchema,
  toolEndStatusSchema,
} from "@chia1104/motoko-wire";
import type { ChildSession, Spent } from "@chia1104/motoko-wire";

import { agentsOf } from "./agent.ts";
import type { AgentDefinition, ModelRef } from "./agent.ts";
import { InvalidRequestError } from "./errors.ts";
import { storedChildren } from "./history.ts";
import type { HistoryEntry } from "./history.ts";
import { sha256 } from "./images.ts";
import { isJson, isJsonObject } from "./json.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import type { StorageScope } from "./scope.ts";
import type { SessionBudget, SubmissionOutcome } from "./session.ts";
import { refusedTitle, THINKING_LEVELS } from "./settings.ts";
import type { StoredApprovalRule, StoredToolSelection } from "./settings.ts";
import { STATE_NAME } from "./state.ts";
import type { StoredState } from "./state.ts";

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
  /** Set for an ask, whose asker waited for its answer, so `withdraw` refuses it as it did. */
  readonly ask?: true;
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
  /** The states its tools keep (`defineState`), by name. Absent for a session with none. */
  readonly state?: StoredState;
  /** The `requestId` that created it. A child session has none: its delegate's call made it. */
  readonly requestId?: string;
  readonly settings: SnapshotSettings;
  readonly history: readonly HistoryEntry[];
  /**
   * In `requestId` order, by code unit, whatever order the runtime kept them in. A child session's are left out: its
   * delegate's call gave it its input, by a `requestId` of the runtime's own.
   */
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

// ─── The shape of a snapshot ──────────────────────────────────────────────────

// Checked and kept as it is, not rebuilt key by key, which would drop an own key `__proto__` as it set it.
const json = z.custom<JsonValue>(isJson, "Not JSON");
const jsonObject = z.custom<JsonObject>(isJsonObject, "Not a JSON object");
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

const inputRuleSchema = z.strictObject({ add: z.array(z.string()) });

const historyEntry = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("user"),
    text: z.string(),
    images: z.array(carriedImage).optional(),
    at: z.number(),
    joined: z.enum(["start", "round"]).optional(),
    metadata: jsonObject.optional(),
    details: jsonObject.optional(),
    requiresApproval: inputRuleSchema.optional(),
    context: z.array(z.string()).optional(),
  }),
  z.strictObject({
    type: z.literal("continue"),
    at: z.number(),
    answered: assistantMessage.optional(),
    requiresApproval: inputRuleSchema.optional(),
  }),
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
    auto: z.literal(true).optional(),
  }),
  z.strictObject({
    type: z.literal("delegate"),
    toolCallId: z.string(),
    children: z.array(childSessionSchema.strict()).min(1),
  }),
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

const earlierDelegate = z.strictObject({
  type: z.literal("delegate"),
  toolCallId: z.string(),
  sessionId: z.string(),
  agent: z.string(),
});

/** An entry, with a delegate's as a snapshot exported before a call could make several child sessions holds it too. */
const carriedEntry = z.preprocess((value) => {
  const earlier = earlierDelegate.safeParse(value);
  if (!earlier.success) return value;
  const { type, toolCallId, ...child } = earlier.data;
  return { type, toolCallId, children: storedChildren(child) };
}, historyEntry);

/**
 * A history without the details a runtime gave a delegate's call before `children` named its child session. They name
 * the child by the id it had where the snapshot comes from. One exported since still holds them, for a call that ended
 * before.
 */
function withoutChildDetails(history: z.output<typeof historyEntry>[]): z.output<typeof historyEntry>[] {
  // The child sessions each delegate's call made, by the call's id, until the call's result.
  const made = new Map<string, readonly ChildSession[]>();
  return history.map((entry) => {
    if (entry.type === "delegate") made.set(entry.toolCallId, entry.children);
    if (entry.type !== "result") return entry;
    const children = made.get(entry.toolCallId) ?? [];
    made.delete(entry.toolCallId);
    const { details, ...rest } = entry;
    const named =
      isJsonObject(details) &&
      Object.keys(details).length === 2 &&
      children.some(({ sessionId, agent }) => details.sessionId === sessionId && details.agent === agent);
    return named ? rest : entry;
  });
}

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
  state: jsonObject
    .refine((states) => Object.keys(states).every((name) => STATE_NAME.test(name)), "Not the states of a session")
    .optional(),
  requestId: z.string().optional(),
  settings: z.strictObject({
    model: modelRef,
    thinkingLevel: z.enum(THINKING_LEVELS).optional(),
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
  history: z.array(carriedEntry).transform(withoutChildDetails),
  submissions: z.array(
    z.strictObject({
      requestId: z.string(),
      title: title.optional(),
      ask: z.literal(true).optional(),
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

// ─── Checking a snapshot ──────────────────────────────────────────────────────

/** The first of `values` that comes twice, or `undefined` for none. */
function repeated(values: Iterable<string>): string | undefined {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return undefined;
}

/**
 * Why a snapshot refuses its session `session`, or `undefined` for one it takes. `before` holds the sessions that come
 * before it, and `all` every session of the snapshot, by their ids.
 *
 * A history must end settled because a runtime reads its next step from it: a run that has not ended would go on with
 * the next input, and run whatever calls and decisions it holds.
 */
function refusedSession(
  session: SessionSnapshot,
  before: ReadonlySet<string>,
  all: ReadonlyMap<string, SessionSnapshot>,
): string | undefined {
  const { id, parent, agent, history } = session;
  if (parent !== undefined && !before.has(parent.sessionId)) {
    return `Session ${id} comes before the session that owns it`;
  }
  if (parent === undefined && agent !== undefined) {
    return `Root session ${id} names an agent, but runs the instance's own`;
  }
  if (parent !== undefined && agent === undefined) return `Child session ${id} names no agent`;
  // A `createSession` retried with it would get the child, which no `listSessions` shows.
  if (parent !== undefined && session.requestId !== undefined) {
    return `Child session ${id} names a requestId, but its delegate's call made it`;
  }
  // No call sets a child session's tools, so no runtime has a selection of a sub-agent's tools to keep.
  if (parent !== undefined && session.settings.tools !== undefined) {
    return `Child session ${id} selects tools, but runs all of its agent's`;
  }
  const twice = repeated(session.submissions.map(({ requestId }) => requestId));
  if (twice !== undefined) return `Session ${id} admitted requestId ${twice} twice`;
  if (history.some((entry, index) => entry.type === "compaction" && entry.firstKept > index)) {
    return `A compaction of session ${id} keeps an entry after itself`;
  }
  const ended = history.findLastIndex((entry) => entry.type === "end");
  if (history.slice(ended + 1).some((entry) => entry.type !== "compaction")) {
    return `Session ${id} has a run that has not ended`;
  }
  for (const entry of history) {
    if (entry.type !== "delegate") continue;
    for (const { sessionId, agent: runs } of entry.children) {
      const child = all.get(sessionId);
      if (child === undefined) return `Session ${id} names child session ${sessionId}, which it lacks`;
      const made = child.parent?.sessionId === id && child.parent.toolCallId === entry.toolCallId;
      if (!made || child.agent !== runs) return `Child session ${child.id} is not one its delegate's call made`;
    }
  }
  return undefined;
}

/**
 * A copy of `value` as JSON holds it: its arrays and objects are new, an object's keys whose value is `undefined` left
 * out and a `-0` a `0`, as JSON leaves them, and each string is the value's own, since nothing changes a string. So the copy holds none
 * of a snapshot's images again, as one made through the snapshot's text would. Throws for what JSON does not hold: a
 * number that is not finite, and anything but plain arrays and objects. A value that holds itself overflows the stack,
 * which throws too.
 */
function jsonCopy(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value === 0 ? 0 : value;
  // `Array.from` reads a hole as `undefined`, which JSON does not hold.
  if (Array.isArray(value)) return Array.from(value, (each) => jsonCopy(each));
  const prototype: unknown = typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Not JSON");
  // `fromEntries` defines each key, so an own key `__proto__` stays one.
  return Object.fromEntries(
    Object.entries(value as object).flatMap(([key, each]) => (each === undefined ? [] : [[key, jsonCopy(each)]])),
  );
}

/**
 * The snapshot `value` is, checked as an import takes it. Throws `InvalidRequestError` for anything else: a value that
 * is not a snapshot of this format and version, two sessions of one id or created with one `requestId`, and a session
 * `refusedSession` refuses, such as one with a run that has not ended.
 *
 * It is a copy of `value` as JSON (`jsonCopy`), every key of its metadata and of a call's details kept, so nothing
 * that changes `value` afterwards changes what an import digests and writes.
 */
export function parseSnapshot(value: unknown): InstanceSnapshot {
  let copy: unknown;
  try {
    copy = jsonCopy(value);
  } catch {
    throw new InvalidRequestError("Not an instance snapshot: it is not JSON");
  }
  const parsed = instanceSnapshot.safeParse(copy);
  if (!parsed.success) throw new InvalidRequestError(`Not an instance snapshot: ${z.prettifyError(parsed.error)}`);
  // SAFETY: the schema checks every field Motoko reads; a reply's other fields are pi-ai's, passed back as they were.
  const snapshot = parsed.data as unknown as InstanceSnapshot;
  const { sessions } = snapshot;
  const twice = repeated(sessions.map(({ id }) => id));
  if (twice !== undefined) throw new InvalidRequestError(`The snapshot holds session ${twice} twice`);
  const created = repeated(sessions.flatMap(({ requestId }) => (requestId === undefined ? [] : [requestId])));
  if (created !== undefined) {
    throw new InvalidRequestError(`Two sessions of the snapshot were created with requestId ${created}`);
  }
  const all = new Map(sessions.map((session) => [session.id, session]));
  const before = new Set<string>();
  for (const session of sessions) {
    const refusal = refusedSession(session, before, all);
    if (refusal !== undefined) throw new InvalidRequestError(refusal);
    before.add(session.id);
  }
  return snapshot;
}

// ─── Importing a snapshot ─────────────────────────────────────────────────────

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
 * What identifies a snapshot to an import: the SHA-256, in hex, of its format, version, scope and sessions as canonical
 * JSON, each history entry in it by the SHA-256 of its own canonical JSON. Two exports of an instance that did not
 * change between them have one digest, whenever they were made, and a later version of the format never shares one
 * with this. An import keeps it with every session it makes, so it tells the same snapshot run again from another.
 *
 * The entries are hashed one at a time, so the text held at once is one entry's with its images, never the snapshot's
 * with every image of every session.
 */
async function snapshotDigest(snapshot: InstanceSnapshot): Promise<string> {
  const sessions: unknown[] = [];
  for (const session of snapshot.sessions) {
    const history: string[] = [];
    for (const entry of session.history) history.push(await sha256(canonicalJson(entry)));
    sessions.push({ ...session, history });
  }
  const { format, version, scope } = snapshot;
  return sha256(canonicalJson({ format, version, scope, sessions }));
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
 * kind of agent, and for a child session of an agent that is not `agent`'s or its sub-agents', so an import runs no
 * agent but the instance's own. The instance it came from may have another name.
 */
export async function prepareSnapshot(value: unknown, agent: AgentDefinition): Promise<PreparedSnapshot> {
  const snapshot = parseSnapshot(value);
  if (snapshot.scope.kind !== agent.kind) {
    throw new InvalidRequestError(
      `The snapshot is of an instance of \`${snapshot.scope.kind}\`, not of \`${agent.kind}\``,
    );
  }
  // A root session runs the instance's agent, and a child session the sub-agent it names.
  const own = agentsOf([agent]);
  const agents = new Map(
    snapshot.sessions.map((session): [string, AgentDefinition] => {
      const runs = session.agent === undefined ? agent : own.get(session.agent);
      if (runs === undefined) {
        throw new InvalidRequestError(
          `Session ${session.id} runs \`${session.agent}\`, which is not an agent of \`${agent.kind}\``,
        );
      }
      return [session.id, runs];
    }),
  );
  return { snapshot, digest: await snapshotDigest(snapshot), agents };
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
