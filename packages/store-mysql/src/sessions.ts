// MySQL has no RETURNING, so a commit stamps a nonce of its own on the session's row as it updates it, and the
// statements after the update act only where the row holds that nonce: the update landed exactly then. An import stamps
// one on the rows it inserts in the same way.
//
// A write's rows go as one table value constructor, never as a `UNION ALL` of a select each: MySQL 8.0.24 overruns its
// thread stack on a union of some 4,000 selects, and 8.0.28 on some 12,000.

import { randomBytes } from "node:crypto";

import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { StorageScope } from "@chia1104/motoko-core";
import type { LoggedEntry, SessionDoc, SessionStore, StoredSession } from "@chia1104/motoko-durable";

import { ER_DUP_ENTRY, ER_LOCK_DEADLOCK, errorNumber, packet } from "./database.ts";
import type { PoolDatabase } from "./database.ts";
import { assertFits, scopeKeyOf } from "./expressions.ts";
import { journalCheck, missingOrOlderSchemaAsVersionError } from "./migrations.ts";
import { durableEntries, durableSessions, INDEXED_LENGTHS } from "./schema.ts";

/** An indexed string is its JSON encoding, so a NUL or a lone surrogate is kept and compared as it is. */
const key = (value: string) => JSON.stringify(value);

/** How many times an import that a deadlock rolled back goes in all, before the deadlock rejects it. */
const IMPORT_TRIES = 5;

const storedOf = (row: { id: string; version: unknown; doc: string; requestId: string | null }): StoredSession => ({
  id: JSON.parse(row.id) as string,
  version: Number(row.version),
  doc: JSON.parse(row.doc) as SessionDoc,
  ...(row.requestId !== null && { requestId: JSON.parse(row.requestId) as string }),
});

// oxlint-disable-next-line typescript/consistent-type-definitions
type Outcome = {
  applied: unknown;
  id: string | null;
  version: unknown;
  doc: string | null;
  request_id: string | null;
  committed: unknown;
};

async function checkedPacket(db: PoolDatabase, statements: readonly SQL[]): Promise<Outcome> {
  const results = await missingOrOlderSchemaAsVersionError(db, () => packet(db, statements));
  const [row] = results.at(-1) as Outcome[];
  journalCheck.assertCurrent(row?.applied);
  return row as Outcome;
}

export function createSessionStore(db: PoolDatabase): SessionStore {
  const t = durableSessions;
  const e = durableEntries;
  const inScope = (scope: StorageScope) => eq(t.scopeKey, scopeKeyOf(scope.kind, scope.name));
  const theSession = (scope: StorageScope, id: string) => and(inScope(scope), eq(t.id, key(id)));
  const read = (where: SQL | undefined) =>
    missingOrOlderSchemaAsVersionError(db, () =>
      db
        .select({ id: t.id, version: t.version, doc: t.doc, requestId: t.requestId })
        .from(t)
        .where(where)
        .orderBy(asc(t.position)),
    );
  return {
    async create(scope, { id, doc, requestId }) {
      const sessionId = key(id);
      const request = requestId === undefined ? null : key(requestId);
      assertFits(sessionId, INDEXED_LENGTHS.durableSessionId, "A durable session's ID");
      if (request !== null) assertFits(request, INDEXED_LENGTHS.requestId, "A durable session's request ID");
      const row = await checkedPacket(db, [
        sql`INSERT INTO ${t} (scope_kind, scope_name, id, request_id, version, doc)
          SELECT * FROM (SELECT ${scope.kind} AS scope_kind, ${scope.name} AS scope_name, ${sessionId} AS id,
              ${request} AS request_id, 1 AS version, ${JSON.stringify(doc)} AS doc) AS a
            WHERE ${journalCheck.current}
          ON DUPLICATE KEY UPDATE position = ${t}.position`,
        sql`SELECT ${journalCheck.applied} AS applied, s.id, s.version, s.doc, s.request_id FROM (SELECT 1) AS one
          LEFT JOIN ${t} AS s ON s.scope_key = ${scopeKeyOf(scope.kind, scope.name)}
            AND ${request === null ? sql`s.id = ${sessionId}` : sql`s.request_id = ${request}`}`,
      ]);
      if (row.id === null || row.doc === null) throw new Error(`The session ${sessionId} was not created`);
      return storedOf({ id: row.id, version: row.version, doc: row.doc, requestId: row.request_id });
    },
    async import(scope, sessions) {
      const nonce = randomBytes(16);
      const scopeKey = scopeKeyOf(scope.kind, scope.name);
      const made = sessions.map(({ id, doc, requestId }, place) => {
        const sessionId = key(id);
        const request = requestId === undefined ? null : key(requestId);
        assertFits(sessionId, INDEXED_LENGTHS.durableSessionId, "A durable session's ID");
        if (request !== null) assertFits(request, INDEXED_LENGTHS.requestId, "A durable session's request ID");
        return sql`ROW(${place}, ${sessionId}, ${request}, ${JSON.stringify(doc)})`;
      });
      const logged = sessions.flatMap(({ id, entries }) =>
        entries.map(({ seq, entry }) => sql`ROW(${key(id)}, ${seq}, ${JSON.stringify(entry)})`),
      );
      // The rows go in only while the scope holds no session, in the order of the sessions, which their positions
      // keep, each stamped with the import's nonce. The first holds the scope's import claim, which a unique key holds
      // once per scope, so an import that raced this one into the empty scope fails the transaction, as an ID or a
      // requestId another session holds does, and writes nothing.
      const insert = sql`INSERT INTO ${t} (scope_kind, scope_name, id, request_id, version, doc, commit_nonce, import_claim)
        SELECT ${scope.kind}, ${scope.name}, made.id, made.request_id, 1, made.doc, ${nonce},
            IF(made.place = 0, TRUE, NULL)
          FROM (VALUES ${sql.join(made, sql`, `)}) AS made (place, id, request_id, doc)
          WHERE ${journalCheck.current} AND NOT EXISTS (SELECT 1 FROM ${t} AS s WHERE s.scope_key = ${scopeKey})
          ORDER BY made.place`;
      const ours = sql`s.scope_key = ${scopeKey} AND s.commit_nonce = ${nonce}`;
      const append = sql`INSERT INTO ${e} (session, seq, entry)
        SELECT s.position, logged.seq, logged.entry FROM ${t} AS s
          JOIN (VALUES ${sql.join(logged, sql`, `)}) AS logged (id, seq, entry) ON s.id = logged.id
          WHERE ${ours}`;
      const outcome = sql`SELECT ${journalCheck.applied} AS applied,
        EXISTS (SELECT 1 FROM ${t} AS s WHERE ${ours}) AS committed`;
      for (let attempt = 1; ; attempt += 1) {
        try {
          const row = await checkedPacket(db, logged.length === 0 ? [insert, outcome] : [insert, append, outcome]);
          return Number(row.committed) === 1;
        } catch (error) {
          if (errorNumber(error) === ER_DUP_ENTRY) return false;
          // Imports that race into an empty scope can each lock the gap the other inserts into, and InnoDB rolls one
          // back, which goes again: it then meets the other's sessions, or the scope as empty as it was.
          if (errorNumber(error) !== ER_LOCK_DEADLOCK || attempt === IMPORT_TRIES) throw error;
        }
      }
    },
    async list(scope) {
      return (await read(inScope(scope))).map(storedOf);
    },
    async read(scope, id) {
      const [row] = await read(theSession(scope, id));
      return row === undefined ? undefined : storedOf(row);
    },
    async entries(scope, id, after) {
      const rows = await missingOrOlderSchemaAsVersionError(db, () =>
        db
          .select({ seq: e.seq, entry: e.entry })
          .from(e)
          .innerJoin(t, eq(e.session, t.position))
          .where(and(theSession(scope, id), gt(e.seq, after)))
          .orderBy(asc(e.seq)),
      );
      return rows.map(({ seq, entry }): LoggedEntry => ({ seq, entry: JSON.parse(entry) as LoggedEntry["entry"] }));
    },
    async commit(scope, id, { version, doc, entries, children = [] }) {
      const nonce = randomBytes(16);
      const scopeKey = scopeKeyOf(scope.kind, scope.name);
      const sessionId = key(id);
      const ours = sql`s.scope_key = ${scopeKey} AND s.id = ${sessionId} AND s.commit_nonce = ${nonce}`;
      const update = sql`UPDATE ${t} AS s SET s.version = s.version + 1, s.doc = ${JSON.stringify(doc)},
          s.commit_nonce = ${nonce}
        WHERE s.scope_key = ${scopeKey} AND s.id = ${sessionId} AND s.version = ${version} AND ${journalCheck.current}`;
      const logged = sql.join(
        entries.map(({ seq, entry }) => sql`ROW(${seq}, ${JSON.stringify(entry)})`),
        sql`, `,
      );
      const append = sql`INSERT INTO ${e} (session, seq, entry)
        SELECT s.position, logged.seq, logged.entry FROM ${t} AS s, (VALUES ${logged}) AS logged (seq, entry)
          WHERE ${ours}`;
      // A child's row goes in only where the session's row holds the commit's nonce, after the scope's others, as its
      // position keeps, so each takes a statement of its own, in order.
      const make = (made: (typeof children)[number]) => {
        const childId = key(made.id);
        assertFits(childId, INDEXED_LENGTHS.durableSessionId, "A durable session's ID");
        return sql`INSERT INTO ${t} (scope_kind, scope_name, id, version, doc)
          SELECT ${scope.kind}, ${scope.name}, ${childId}, 1, ${JSON.stringify(made.doc)} FROM ${t} AS s
            WHERE ${ours}`;
      };
      const outcome = sql`SELECT ${journalCheck.applied} AS applied,
        EXISTS (SELECT 1 FROM ${t} AS s WHERE ${ours}) AS committed`;
      const row = await checkedPacket(db, [
        update,
        ...(entries.length === 0 ? [] : [append]),
        ...children.map(make),
        outcome,
      ]);
      return Number(row.committed) === 1;
    },
    async delete(scope, id) {
      await checkedPacket(db, [
        sql`DELETE FROM ${t} WHERE ${theSession(scope, id)} AND ${journalCheck.current}`,
        sql`SELECT ${journalCheck.applied} AS applied`,
      ]);
    },
  };
}
