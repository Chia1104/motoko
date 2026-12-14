import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vite-plus/test";

import {
  registerRecoveryConformance,
  registerRuntimeConformance,
  registerSnapshotConformance,
} from "@chia1104/motoko-core/testing";
import type { RuntimeConformanceProvider } from "@chia1104/motoko-core/testing";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import type { SessionStore } from "@chia1104/motoko-durable";
import { crashableDurable, registerSessionStoreConformance } from "@chia1104/motoko-durable/testing";

import {
  createPostgresSessionStore,
  migrate,
  MIGRATIONS_SCHEMA,
  MIGRATIONS_TABLE,
  SchemaVersionError,
} from "../src/durable.ts";
import { migrate as migratePGlite } from "../src/pglite.ts";
import { createSessionStore } from "../src/sessions.ts";

import { DATABASE_URL, newPool, Recording, temporaryDatabase } from "./helpers.ts";

interface SessionBackend {
  readonly store: SessionStore;
  recording(): { store: SessionStore; recording: Recording<object> };
  /** Runs a statement of the test's own on the database. */
  query(text: string, params: unknown[]): Promise<unknown>;
  close(): Promise<void>;
}

const backends: readonly { name: string; open: () => Promise<SessionBackend> }[] = [
  {
    name: "PGlite",
    async open() {
      const pglite = await PGlite.create();
      await migratePGlite(pglite);
      return {
        store: createSessionStore(drizzle({ client: pglite })),
        recording() {
          const recording = new Recording(pglite);
          return { store: createSessionStore(drizzle({ client: recording.client })), recording };
        },
        query: (text, params) => pglite.query(text, params),
        close: () => pglite.close(),
      };
    },
  },
  ...(DATABASE_URL === undefined
    ? []
    : [
        {
          name: "Postgres",
          async open() {
            const database = await temporaryDatabase(DATABASE_URL as string);
            const pool = newPool(database.url, 8);
            await migrate(pool);
            return {
              store: createPostgresSessionStore(pool),
              recording() {
                const recording = new Recording(pool);
                return { store: createPostgresSessionStore(recording.client), recording };
              },
              query: (text: string, params: unknown[]) => pool.query(text, params),
              async close() {
                try {
                  await pool.end();
                } finally {
                  await database.drop();
                }
              },
            };
          },
        },
      ]),
];

for (const backend of backends) {
  registerSessionStoreConformance({ describe, it }, `the session store on ${backend.name}`, async (use) => {
    const opened = await backend.open();
    try {
      await use(opened.store);
    } finally {
      await opened.close();
    }
  });

  registerRuntimeConformance({ describe, it }, `the durable runtime on ${backend.name}`, async (use) => {
    const opened = await backend.open();
    try {
      await use((setup) => createDurableRuntime({ ...setup, store: opened.store, ports: {} }));
    } finally {
      await opened.close();
    }
  });

  const durableOn: RuntimeConformanceProvider = async (use) => {
    const opened = await backend.open();
    try {
      await use((setup) => createDurableRuntime({ ...setup, store: opened.store, ports: {} }));
    } finally {
      await opened.close();
    }
  };
  registerSnapshotConformance(
    { describe, it },
    `a snapshot of the durable runtime on ${backend.name}`,
    durableOn,
    durableOn,
  );

  registerRecoveryConformance(
    { describe, it },
    `the durable runtime on ${backend.name} across a crash`,
    async (use) => {
      const opened = await backend.open();
      try {
        await use(crashableDurable(opened.store));
      } finally {
        await opened.close();
      }
    },
  );

  describe(`the session store's request IDs on ${backend.name}`, () => {
    it("creates a session for a long requestId that does not compress, and returns it for that requestId", async () => {
      const opened = await backend.open();
      try {
        const scope = { kind: "agent", name: "long" };
        const doc = { createdAt: 1, updatedAt: 1, model: { provider: "p", modelId: "m" }, head: 0, active: false };
        // 6,000 random bytes in base64: past Postgres's largest index entry, about 2.7 KB, even once compressed.
        const bytes = crypto.getRandomValues(new Uint8Array(6_000));
        const requestId = btoa(String.fromCharCode(...bytes));
        const session = { id: "s-1", doc: { ...doc, queue: [], submissions: {} }, requestId };
        expect((await opened.store.create(scope, session)).id).toBe("s-1");
        expect((await opened.store.create(scope, { ...session, id: "s-2" })).id).toBe("s-1");
        expect((await opened.store.create(scope, { ...session, id: "s-3", requestId: `${requestId}.` })).id).toBe(
          "s-3",
        );
      } finally {
        await opened.close();
      }
    });
  });

  describe(`the session store's journal check on ${backend.name}`, () => {
    it("writes nothing of an import once a newer release migrated the database", async () => {
      const opened = await backend.open();
      try {
        const scope = { kind: "agent", name: "newer" };
        const empty = { kind: "agent", name: "newer-empty" };
        const doc = {
          createdAt: 1,
          updatedAt: 1,
          model: { provider: "p", modelId: "m" },
          head: 0,
          active: false,
          queue: [],
          submissions: {},
        };
        await opened.store.create(scope, { id: "s-1", doc });
        const entries = [{ seq: 1, entry: { type: "continue" as const, at: 1, submissionId: "u-1" } }];
        const journal = `${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`;
        const future = "29991231000000_from_the_future";
        await opened.query(`INSERT INTO ${journal} (hash, created_at, name) VALUES ('x', 0, $1)`, [future]);
        // An import of a session the scope holds appends nothing to that session's log either.
        await expect(opened.store.import(scope, [{ id: "s-1", doc, entries }])).rejects.toBeInstanceOf(
          SchemaVersionError,
        );
        await expect(opened.store.import(empty, [{ id: "s-2", doc, entries }])).rejects.toBeInstanceOf(
          SchemaVersionError,
        );
        await opened.query(`DELETE FROM ${journal} WHERE name = $1`, [future]);
        expect(await opened.store.entries(scope, "s-1", 0)).toEqual([]);
        expect(await opened.store.list(empty)).toEqual([]);
      } finally {
        await opened.close();
      }
    });
  });

  describe(`the session store on ${backend.name}, on a database an older release migrated`, () => {
    it("refuses an import with a SchemaVersionError, and writes nothing of it", async () => {
      const opened = await backend.open();
      try {
        const scope = { kind: "agent", name: "older" };
        const doc = {
          createdAt: 1,
          updatedAt: 1,
          model: { provider: "p", modelId: "m" },
          head: 0,
          active: false,
          queue: [],
          submissions: {},
        };
        // The database as the release before the import claim left it.
        const journal = `${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`;
        await opened.query(`ALTER TABLE motoko.durable_sessions DROP COLUMN import_claim`, []);
        await opened.query(`DELETE FROM ${journal} WHERE name = $1`, ["20261215141824_durable_import_claim"]);
        await expect(opened.store.import(scope, [{ id: "s-1", doc, entries: [] }])).rejects.toMatchObject({
          name: "SchemaVersionError",
          state: "older",
        });
        await opened.query(`ALTER TABLE motoko.durable_sessions ADD COLUMN import_claim boolean`, []);
        await opened.query(`INSERT INTO ${journal} (hash, created_at, name) VALUES ('x', 0, $1)`, [
          "20261215141824_durable_import_claim",
        ]);
        expect(await opened.store.list(scope)).toEqual([]);
      } finally {
        await opened.close();
      }
    });
  });

  describe(`the session store's round trips on ${backend.name}`, () => {
    it("costs one statement for each read and write, and two for a create whose requestId was used", async () => {
      const opened = await backend.open();
      try {
        const { store, recording } = opened.recording();
        const scope = { kind: "agent", name: "trips" };
        const doc = { createdAt: 1, updatedAt: 1, model: { provider: "p", modelId: "m" }, head: 0, active: false };
        const counted = async (call: () => Promise<unknown>) => {
          recording.reset();
          await call();
          return recording.statements.length;
        };
        const session = { id: "s-1", doc: { ...doc, queue: [], submissions: {} }, requestId: "r-1" };
        expect({
          create: await counted(() => store.create(scope, session)),
          createAgain: await counted(() => store.create(scope, { ...session, id: "s-2" })),
          read: await counted(() => store.read(scope, "s-1")),
          list: await counted(() => store.list(scope)),
          entries: await counted(() => store.entries(scope, "s-1", 0)),
          commit: await counted(() =>
            store.commit(scope, "s-1", {
              version: 1,
              doc: { ...session.doc, head: 1 },
              entries: [{ seq: 1, entry: { type: "continue", at: 1, submissionId: "x" } }],
            }),
          ),
          delete: await counted(() => store.delete(scope, "s-1")),
          import: await counted(() =>
            store.import(scope, [
              {
                id: "i-1",
                doc: session.doc,
                entries: [{ seq: 1, entry: { type: "continue", at: 1, submissionId: "x" } }],
              },
              { id: "i-2", doc: session.doc, requestId: "r-2", entries: [] },
            ]),
          ),
        }).toEqual({ create: 1, createAgain: 2, read: 1, list: 1, entries: 1, commit: 1, delete: 1, import: 1 });
      } finally {
        await opened.close();
      }
    });
  });
}

describe("the session store on an unmigrated database", () => {
  it("refuses every call with a SchemaVersionError", async () => {
    const pglite = await PGlite.create();
    try {
      const store = createSessionStore(drizzle({ client: pglite }));
      const scope = { kind: "agent", name: "bare" };
      const doc = { createdAt: 1, updatedAt: 1, model: { provider: "p", modelId: "m" }, head: 0, active: false };
      const calls: (() => Promise<unknown>)[] = [
        () => store.create(scope, { id: "s-1", doc: { ...doc, queue: [], submissions: {} } }),
        () => store.import(scope, [{ id: "s-1", doc: { ...doc, queue: [], submissions: {} }, entries: [] }]),
        () => store.list(scope),
        () => store.read(scope, "s-1"),
        () => store.entries(scope, "s-1", 0),
        () => store.commit(scope, "s-1", { version: 1, doc: { ...doc, queue: [], submissions: {} }, entries: [] }),
        () => store.delete(scope, "s-1"),
      ];
      for (const call of calls) await expect(call()).rejects.toBeInstanceOf(SchemaVersionError);
    } finally {
      await pglite.close();
    }
  });
});
