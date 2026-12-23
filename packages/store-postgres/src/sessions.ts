import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { StorageScope } from "@chia1104/motoko-core";
import type { LoggedEntry, SessionDoc, SessionStore, StoredSession } from "@chia1104/motoko-durable";

import { errorCode, rowsOf, UNIQUE_VIOLATION } from "./database.ts";
import type { Database } from "./database.ts";
import { journalCheck, missingOrOlderSchemaAsVersionError } from "./migrations.ts";
import { durableEntries, durableSessions } from "./schema.ts";

const name = (column: { name: string }): SQL => sql`${sql.identifier(column.name)}`;

/** An indexed string is its JSON encoding, so a NUL or a lone surrogate is kept and compared as it is. */
const key = (value: string) => JSON.stringify(value);

/**
 * A scope's key in the unique indexes: the SHA-256 in hex of its kind's UTF-8, a NUL, and its name's UTF-8, which fits
 * an index entry however long the scope is. Neither part holds a NUL. A read compares the kind and the name too.
 */
const scopeKeyOf = ({ kind, name }: StorageScope) =>
  sql`encode(sha256(convert_to(${kind}::text, 'UTF8') || decode('00', 'hex') || convert_to(${name}::text, 'UTF8')), 'hex')`;

const inScope = (scope: StorageScope) =>
  and(
    eq(durableSessions.scopeKey, scopeKeyOf(scope)),
    eq(durableSessions.scopeKind, scope.kind),
    eq(durableSessions.scopeName, scope.name),
  );

const theSession = (scope: StorageScope, id: string) => and(inScope(scope), eq(durableSessions.id, key(id)));

const storedOf = (row: { id: string; version: number; doc: string; requestId: string | null }): StoredSession => ({
  id: JSON.parse(row.id) as string,
  version: row.version,
  doc: JSON.parse(row.doc) as SessionDoc,
  ...(row.requestId !== null && { requestId: JSON.parse(row.requestId) as string }),
});

const columns = {
  id: durableSessions.id,
  version: durableSessions.version,
  doc: durableSessions.doc,
  requestId: durableSessions.requestId,
};

async function checkedWrite<Row extends Record<string, unknown>>(
  db: Database,
  write: (current: SQL) => SQL,
): Promise<Row> {
  const rows = await missingOrOlderSchemaAsVersionError(db, () =>
    rowsOf<Row & { applied: string[] }>(
      db,
      sql`WITH journal AS (SELECT ${journalCheck.applied} AS applied) ${write(
        sql`(SELECT ${journalCheck.current(sql`journal.applied`)} FROM journal)`,
      )}`,
    ),
  );
  const row = rows[0];
  journalCheck.assertCurrent(row?.applied);
  return row as Row;
}

/**
 * A `requestId`'s key in the unique index: its SHA-256 in hex, which fits an index entry however long the `requestId`
 * is. A read compares the `requestId` itself too.
 */
const hashOf = (request: string) => sql`encode(sha256(convert_to(${request}::text, 'UTF8')), 'hex')`;

export function createSessionStore(db: Database): SessionStore {
  const t = durableSessions;
  const read = (where: SQL | undefined) =>
    missingOrOlderSchemaAsVersionError(db, () => db.select(columns).from(t).where(where).orderBy(asc(t.position)));
  return {
    async create(scope, { id, doc, requestId }) {
      const request = requestId === undefined ? null : key(requestId);
      const text = JSON.stringify(doc);
      const { version } = await checkedWrite<{ version: unknown }>(
        db,
        (current) => sql`, created AS (
          INSERT INTO ${t} (${name(t.scopeKind)}, ${name(t.scopeName)}, ${name(t.scopeKey)}, ${name(t.id)},
              ${name(t.requestId)}, ${name(t.requestHash)}, ${name(t.version)}, ${name(t.doc)})
            SELECT ${scope.kind}::text, ${scope.name}::text, ${scopeKeyOf(scope)}, ${key(id)}::text, ${request}::text,
                ${request === null ? null : hashOf(request)}, 1, ${text}::text
              WHERE ${current}
            ON CONFLICT (${name(t.scopeKey)}, ${name(t.requestHash)}) DO NOTHING
            RETURNING ${name(t.version)}
        )
        SELECT journal.applied, created.version FROM journal LEFT JOIN created ON true`,
      );
      if (version !== null || request === null) {
        return storedOf({ id: key(id), version: 1, doc: text, requestId: request });
      }
      // Another create took the requestId. ON CONFLICT waited for it to commit, so this statement sees its row.
      const [known] = await read(and(inScope(scope), eq(t.requestHash, hashOf(request)), eq(t.requestId, request)));
      if (known === undefined) throw new Error(`The session created with requestId ${request} is gone`);
      return storedOf(known);
    },
    async import(scope, sessions) {
      const e = durableEntries;
      const logged = sessions.flatMap(({ id, entries }) =>
        entries.map(({ seq, entry }) => ({ id: key(id), seq, entry: JSON.stringify(entry) })),
      );
      try {
        // The rows go in only while the scope holds no session, in the order of the sessions, which their positions
        // keep. The first holds the scope's import claim, which a unique index holds once per scope, so an import
        // that raced this one into the empty scope fails the statement, as an ID or a requestId another session
        // holds does, and writes nothing.
        const { created } = await checkedWrite<{ created: unknown }>(
          db,
          (current) => sql`, created AS (
            INSERT INTO ${t} (${name(t.scopeKind)}, ${name(t.scopeName)}, ${name(t.scopeKey)}, ${name(t.id)},
                ${name(t.requestId)}, ${name(t.requestHash)}, ${name(t.version)}, ${name(t.doc)}, ${name(t.importClaim)})
              SELECT ${scope.kind}::text, ${scope.name}::text, ${scopeKeyOf(scope)}, made.id, made.request,
                  encode(sha256(convert_to(made.request, 'UTF8')), 'hex'), 1, made.doc,
                  CASE WHEN made.place = 1 THEN true END
                FROM unnest(${sql.param(sessions.map(({ id }) => key(id)))}::text[],
                  ${sql.param(sessions.map(({ requestId }) => (requestId === undefined ? null : key(requestId))))}::text[],
                  ${sql.param(sessions.map(({ doc }) => JSON.stringify(doc)))}::text[])
                  WITH ORDINALITY AS made (id, request, doc, place)
                WHERE ${current} AND NOT EXISTS (SELECT 1 FROM ${t} WHERE ${inScope(scope)})
                ORDER BY made.place
              RETURNING ${name(t.position)}, ${name(t.id)}
          ), appended AS (
            INSERT INTO ${e} (${name(e.session)}, ${name(e.seq)}, ${name(e.entry)})
              SELECT created.position, logged.seq, logged.entry FROM created
                JOIN unnest(${sql.param(logged.map(({ id }) => id))}::text[],
                  ${sql.param(logged.map(({ seq }) => seq))}::bigint[],
                  ${sql.param(logged.map(({ entry }) => entry))}::text[]) AS logged (id, seq, entry)
                ON logged.id = created.id
          )
          SELECT journal.applied, (SELECT count(*) FROM created) AS created FROM journal`,
        );
        return Number(created) > 0;
      } catch (error) {
        if (errorCode(error) === UNIQUE_VIOLATION) return false;
        throw error;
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
          .select({ seq: durableEntries.seq, entry: durableEntries.entry })
          .from(durableEntries)
          .innerJoin(t, eq(durableEntries.session, t.position))
          .where(and(theSession(scope, id), gt(durableEntries.seq, after)))
          .orderBy(asc(durableEntries.seq)),
      );
      return rows.map(({ seq, entry }): LoggedEntry => ({ seq, entry: JSON.parse(entry) as LoggedEntry["entry"] }));
    },
    async commit(scope, id, { version, doc, entries, children = [] }) {
      const e = durableEntries;
      // The children's rows go in only where the update landed, after the scope's others and in their order, as their
      // positions keep.
      const made =
        children.length === 0
          ? sql``
          : sql`, made AS (
          INSERT INTO ${t} (${name(t.scopeKind)}, ${name(t.scopeName)}, ${name(t.scopeKey)}, ${name(t.id)},
              ${name(t.version)}, ${name(t.doc)})
            SELECT ${scope.kind}::text, ${scope.name}::text, ${scopeKeyOf(scope)}, child.id, 1, child.doc
              FROM committed, unnest(${sql.param(children.map((child) => key(child.id)))}::text[],
                ${sql.param(children.map((child) => JSON.stringify(child.doc)))}::text[])
                WITH ORDINALITY AS child (id, doc, place)
              ORDER BY child.place
        )`;
      const { committed } = await checkedWrite<{ committed: unknown }>(
        db,
        (current) => sql`, committed AS (
          UPDATE ${t} SET ${name(t.version)} = ${name(t.version)} + 1, ${name(t.doc)} = ${JSON.stringify(doc)}::text
            WHERE ${theSession(scope, id)} AND ${name(t.version)} = ${version}::bigint AND ${current}
            RETURNING ${name(t.position)}
        ), appended AS (
          INSERT INTO ${e} (${name(e.session)}, ${name(e.seq)}, ${name(e.entry)})
            SELECT committed.position, logged.seq, logged.entry FROM committed,
              unnest(${sql.param(entries.map(({ seq }) => seq))}::bigint[],
                ${sql.param(entries.map(({ entry }) => JSON.stringify(entry)))}::text[]) AS logged (seq, entry)
        )${made}
        SELECT journal.applied, (SELECT count(*) FROM committed) AS committed FROM journal`,
      );
      return Number(committed) === 1;
    },
    async delete(scope, id) {
      await checkedWrite(
        db,
        (current) => sql`, deleted AS (DELETE FROM ${t} WHERE ${theSession(scope, id)} AND ${current})
          SELECT journal.applied FROM journal`,
      );
    },
  };
}
