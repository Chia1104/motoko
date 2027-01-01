import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationId, JsonObject, Tx } from "@earendil-works/pi-durable";

import type {
  JsonObject as MetadataObject,
  SessionInfo,
  StoredApprovalRule,
  StoredToolSelection,
} from "@chia1104/motoko-core";
import { titleOf } from "@chia1104/motoko-wire";
import type { RunStatus } from "@chia1104/motoko-wire";

import type { EpochMs } from "./calls.ts";

export type SessionRecord = {
  createdAt: EpochMs;
  updatedAt: EpochMs;
  title?: string;
  firstMessage?: string;
  metadata?: JsonObject;
  requiresApproval?: StoredApprovalRule;
  /** Set once an input of the session came with a `requiresApproval`, so the approval gate reads its runs' inputs. */
  inputRules?: true;
  /**
   * The tiers the run the newest `continue` started gates besides its inputs': those the continue added, and those it
   * carried on that no input of pi-durable's holds, as an earlier continue's or an imported history's. `submissionId` is
   * the continue's, which the run's inputs in `pi.live` name. For a session an import made, before its first continue,
   * it is absent, and the tiers are those the history's last run gated.
   */
  continued?: { submissionId?: number; add: string[] };
  /**
   * The `tools` selection as `createSession`, `configure` or an import gave it. pi-durable keeps it as the agent's tools
   * to remove, which are worked out again from it once the agent's tools change (`Opened.matchTools`).
   */
  tools?: StoredToolSelection;
  /** pi-durable has no such limit, so the runtime's gate counts a run's calls. */
  maxToolCalls?: number;
  maxRunCost?: number;
  budget?: { maxCost?: number; maxTokens?: number };
  requestId?: string;
  agent?: string;
  /**
   * The session that owns a child session, and the key of its delegate's task, which a child an import made lacks.
   */
  parent?: { sessionId: string; key?: string };
  /**
   * For a session an `import` made: its id in the snapshot, and the snapshot's digest, by which an import of that
   * snapshot finds it and an import of another is refused.
   */
  imported?: { from: string; snapshot: string };
};

type Sessions = {
  sessions: Record<string, SessionRecord>;
  /**
   * The conversations the host erases once the instance lets go: deleted sessions', and those of an import that has
   * yet to land them.
   */
  erasing: number[];
  /** The names of the agent's tools when the sessions' selections of tools were last applied to pi-durable's filters. */
  agentTools?: string[];
};

export const SessionsDoc = defineDoc<Sessions>({
  kind: "runtime.sessions",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {}, erasing: [] }),
  // A change that removes a session is stored whole, and pi-durable then drops the document's earlier revisions, since a
  // session-scoped document keeps only its current state. So the removed record's title, first message and metadata
  // leave storage in the commit that deletes it.
  checkpointWhen: (_value, ops, { deltasSinceBase }) =>
    deltasSinceBase >= 64 || ops.some((op) => op[0] === "d" && op[1][0] === "sessions"),
});

/**
 * What tells a session from every other, also from one of another store: a store counts its ids from the start, and an
 * import gives a session an id that another session of the store it came from may have. The `requestId`s of its calls
 * hold it. The commit that makes a conversation gives it one (`keySession`), also a conversation that an app extension
 * makes, whose calls run the agent's tools too.
 */
export const SessionKeyDoc = defineDoc<{ key: string }>({
  kind: "runtime.session-key",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ key: "" }),
  checkpointWhen: () => false,
});

/** Gives a conversation the commit makes a key of its own. */
export async function keySession(tx: Tx, id: ConversationId): Promise<void> {
  (await tx.doc(SessionKeyDoc, id)).key = crypto.randomUUID();
}

/**
 * The title each `submit` of a session returned, by the id of the submission it admitted, which a retry of it returns
 * again whatever the session is called since.
 */
export const TitlesDoc = defineDoc<{ titles: Record<string, string> }>({
  kind: "runtime.titles",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ titles: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** The sessions document as an instance last read it. */
export interface SessionsState {
  readonly sessions: Readonly<Record<string, Readonly<SessionRecord>>>;
  readonly erasing: readonly number[];
  readonly agentTools?: readonly string[];
}

export function withChildren(sessions: Readonly<Record<string, SessionRecord>>, sessionId: string): string[] {
  const children = new Map<string, string[]>();
  for (const [id, record] of Object.entries(sessions)) {
    const parent = record.parent?.sessionId;
    if (parent === undefined) continue;
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [id]);
    else siblings.push(id);
  }
  const breadthFirst = [sessionId];
  for (const parent of breadthFirst) {
    for (const child of children.get(parent) ?? []) breadthFirst.push(child);
  }
  return breadthFirst;
}

export function infoOf(
  id: string,
  { createdAt, updatedAt, title, firstMessage, metadata }: SessionRecord,
  status: RunStatus,
): SessionInfo {
  const named = title ?? firstMessage;
  return {
    id,
    createdAt,
    updatedAt,
    ...(named !== undefined && { title: named }),
    // SAFETY: the runtime checked the metadata was a JSON object. A JSON copy, because a commit's document is a
    // pi-durable proxy that `structuredClone` cannot copy.
    ...(metadata !== undefined && { metadata: JSON.parse(JSON.stringify(metadata)) as MetadataObject }),
    status,
  };
}

/** Marks a session as changed now and, for its first input, keeps the title its text gives. */
export function touch(record: SessionRecord | undefined, text?: string): void {
  if (record === undefined) return;
  record.updatedAt = Date.now();
  if (record.firstMessage !== undefined || text === undefined) return;
  const first = titleOf(text);
  if (first !== undefined) record.firstMessage = first;
}
