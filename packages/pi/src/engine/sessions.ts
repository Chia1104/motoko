import { isJsonValue } from "@earendil-works/chord/json";
import { defineDoc } from "@earendil-works/pi-durable";
import type { JsonObject } from "@earendil-works/pi-durable";

import type { JsonObject as MetadataObject, SessionInfo, StoredApprovalRule } from "@chia1104/motoko-core";
import { titleOf } from "@chia1104/motoko-wire";

import type { EpochMs } from "./calls.ts";

// These are type aliases, not interfaces, because the document must be a pi `JsonObject`, and only an alias has the
// implicit index signature that `JsonObject` takes.
// oxlint-disable-next-line typescript/consistent-type-definitions
export type SessionRecord = {
  createdAt: EpochMs;
  updatedAt: EpochMs;
  title?: string;
  firstMessage?: string;
  metadata?: JsonObject;
  requiresApproval?: StoredApprovalRule;
  budget?: { maxCost?: number; maxTokens?: number };
  requestId?: string;
  agent?: string;
  parent?: { sessionId: string; toolCallId: string };
};

/**
 * The sessions of an instance; the conversations of deleted sessions still to erase, each kept until the host has
 * erased it and, in a scope that `storesImages`, the image store has deleted its images; and whether any instance of
 * the scope opened with an image store, so the scope's images are deleted whatever image store the runtime has then.
 */
export const SessionsDoc = defineDoc<{
  sessions: Record<string, SessionRecord>;
  erasing: number[];
  storesImages?: true;
}>({
  kind: "runtime.sessions",
  version: 3,
  scope: "session",
  initial: () => ({ sessions: {}, erasing: [] }),
  // Version 2 gave a record its `budget`, and version 3 the document its `storesImages`, which a document of an older
  // version, whose `erasing` keeps every conversation whose images are still to delete, goes without until an instance
  // opens with an image store.
  // SAFETY: a document of version 1 or 2 holds `sessions` and `erasing`, and a record of version 1 has no budget.
  migrate: (value) => value as { sessions: Record<string, SessionRecord>; erasing: number[] },
  // A change that removes a session is stored whole, and pi-durable then drops the document's earlier revisions, since a
  // session-scoped document keeps only its current state. So the removed record's title, first message and metadata
  // leave storage in the commit that deletes it.
  checkpointWhen: (_value, ops, { deltasSinceBase }) =>
    deltasSinceBase >= 64 || ops.some((op) => op[0] === "d" && op[1][0] === "sessions"),
});

/** The sessions document as an instance last read it. */
export interface SessionsState {
  readonly sessions: Readonly<Record<string, Readonly<SessionRecord>>>;
  readonly erasing: readonly number[];
  readonly storesImages?: true;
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

export const isJsonObject = (value: unknown): value is MetadataObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && isJsonValue(value);

export function infoOf(
  id: string,
  { createdAt, updatedAt, title, firstMessage, metadata }: SessionRecord,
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
