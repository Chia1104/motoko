import { defineDoc } from "@earendil-works/pi-durable";
import type { JsonObject } from "@earendil-works/pi-durable";

import type { StoredApprovalRule } from "@chia1104/motoko-core";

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
  requestId?: string;
  agent?: string;
  parent?: { sessionId: string; toolCallId: string };
};

export const SessionsDoc = defineDoc<{ sessions: Record<string, SessionRecord>; erasing: number[] }>({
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
