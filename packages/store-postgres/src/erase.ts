import type { ConversationId } from "@earendil-works/pi-durable";
import { sql } from "drizzle-orm";

import type { LeaseRow } from "@chia1104/motoko-pi/store";

import { rowsOf } from "./database.ts";
import type { Database } from "./database.ts";
import { conversations, documentRevisions, documents, entries, scopes, submissions, tasks } from "./schema.ts";

/**
 * Erases conversation `id` and what it owns in one statement, fenced by `lease`. Resolves the ids of the conversations
 * it erased, none when it skipped them, or `undefined` when the lease did not hold.
 */
export async function eraseConversation(
  db: Database,
  lease: LeaseRow,
  id: ConversationId,
): Promise<number[] | undefined> {
  const scope = sql`${lease.scopeId}::bigint`;
  const rows = await rowsOf<{ fenced: unknown; erased: unknown }>(
    db,
    sql`WITH RECURSIVE
      fence AS (UPDATE ${scopes} SET ${sql.identifier(scopes.leaseToken.name)} = ${scopes.leaseToken}
        WHERE ${scopes.scopeId} = ${scope} AND ${scopes.leaseToken} = ${lease.token}::bigint
          AND ${scopes.leaseExpiresAt} > clock_timestamp()
        RETURNING ${scopes.scopeId}),
      owned(id) AS (
        SELECT c.id FROM ${conversations} c, fence WHERE c.scope_id = fence.scope_id AND c.id = ${id}::bigint
        UNION
        SELECT c.id FROM ${conversations} c JOIN owned o ON c.owner_conversation_id = o.id WHERE c.scope_id = ${scope}
      ),
      unfinished_tasks AS (
        SELECT 1 FROM ${tasks} t WHERE t.scope_id = ${scope}
          AND t.conversation_id IN (SELECT id FROM owned) AND t.status <> 'terminal'
      ),
      orphaned_forks AS (
        SELECT 1 FROM ${conversations} c WHERE c.scope_id = ${scope}
          AND c.parent_conversation_id IN (SELECT id FROM owned) AND c.id NOT IN (SELECT id FROM owned)
      ),
      doomed AS (
        SELECT id FROM owned
          WHERE NOT EXISTS (SELECT 1 FROM unfinished_tasks) AND NOT EXISTS (SELECT 1 FROM orphaned_forks)
      ),
      doomed_tasks AS (
        SELECT t.id FROM ${tasks} t WHERE t.scope_id = ${scope} AND t.conversation_id IN (SELECT id FROM doomed)
      ),
      doomed_documents AS (
        SELECT d.id FROM ${documents} d WHERE d.scope_id = ${scope} AND (
          (d.scope_kind = 'conversation' AND d.owner_id IN (SELECT id FROM doomed))
          OR (d.scope_kind = 'task' AND d.owner_id IN (SELECT id FROM doomed_tasks)))
      ),
      erased_revisions AS (DELETE FROM ${documentRevisions}
        WHERE scope_id = ${scope} AND document_id IN (SELECT id FROM doomed_documents)),
      erased_documents AS (DELETE FROM ${documents}
        WHERE scope_id = ${scope} AND id IN (SELECT id FROM doomed_documents)),
      erased_submissions AS (DELETE FROM ${submissions}
        WHERE scope_id = ${scope} AND conversation_id IN (SELECT id FROM doomed)),
      erased_tasks AS (DELETE FROM ${tasks} WHERE scope_id = ${scope} AND id IN (SELECT id FROM doomed_tasks)),
      erased_entries AS (DELETE FROM ${entries}
        WHERE scope_id = ${scope} AND conversation_id IN (SELECT id FROM doomed)),
      erased_conversations AS (DELETE FROM ${conversations}
        WHERE scope_id = ${scope} AND id IN (SELECT id FROM doomed) RETURNING id)
      SELECT (SELECT count(*) FROM fence) AS fenced,
        (SELECT coalesce(json_agg(id), '[]'::json)::text FROM erased_conversations) AS erased`,
  );
  if (Number(rows[0]?.fenced ?? 0) === 0) return undefined;
  return (JSON.parse(String(rows[0]?.erased ?? "[]")) as unknown[]).map(Number);
}
