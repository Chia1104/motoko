import mysql from "mysql2/promise";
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

import { createMysqlSessionStore, migrate, MIGRATIONS_TABLE, SchemaVersionError } from "../src/durable.ts";

import { MYSQL_URL, newPool, nextRelease, Recording, statementsOf, temporaryDatabase } from "./helpers.ts";

async function open(): Promise<{
  store: SessionStore;
  pool: mysql.Pool;
  recording: () => Recording;
  close(): Promise<void>;
}> {
  const database = await temporaryDatabase(MYSQL_URL as string);
  const pool = newPool(database.url, 8);
  await migrate(pool);
  return {
    store: createMysqlSessionStore(pool),
    pool,
    recording: () => new Recording(pool),
    async close() {
      try {
        await pool.end();
      } finally {
        await database.drop();
      }
    },
  };
}

const doc = {
  createdAt: 1,
  updatedAt: 1,
  model: { provider: "p", modelId: "m" },
  providerSessionId: "provider-1",
  head: 0,
  active: false,
  queue: [],
  submissions: {},
};

describe.skipIf(MYSQL_URL === undefined)("the session store on MySQL", () => {
  registerSessionStoreConformance({ describe, it }, "conformance", async (use) => {
    const opened = await open();
    try {
      await use(opened.store);
    } finally {
      await opened.close();
    }
  });

  const durableOn: RuntimeConformanceProvider = async (use) => {
    const opened = await open();
    try {
      await use((setup) => createDurableRuntime({ ...setup, store: opened.store, ports: {} }));
    } finally {
      await opened.close();
    }
  };
  registerRuntimeConformance({ describe, it }, "the durable runtime", durableOn);
  registerSnapshotConformance({ describe, it }, "a snapshot of the durable runtime", durableOn, durableOn);

  registerRecoveryConformance({ describe, it }, "the durable runtime across a crash", async (use) => {
    const opened = await open();
    try {
      await use(crashableDurable(opened.store));
    } finally {
      await opened.close();
    }
  });

  it("costs one round trip for each read and write, a transaction for each write", async () => {
    const opened = await open();
    try {
      const recording = opened.recording();
      const store = createMysqlSessionStore(recording.client);
      const scope = { kind: "agent", name: "trips" };
      const counted = async (call: () => Promise<unknown>) => {
        recording.reset();
        await call();
        return recording.statements.length;
      };
      const session = { id: "s-1", doc, requestId: "r-1" };
      expect({
        create: await counted(() => store.create(scope, session)),
        createAgain: await counted(() => store.create(scope, { ...session, id: "s-2" })),
        read: await counted(() => store.read(scope, "s-1")),
        list: await counted(() => store.list(scope)),
        entries: await counted(() => store.entries(scope, "s-1", 0)),
        commit: await counted(() =>
          store.commit(scope, "s-1", {
            version: 1,
            doc: { ...doc, head: 1 },
            entries: [{ seq: 1, entry: { type: "continue", at: 1, submissionId: "x" } }],
          }),
        ),
        delete: await counted(() => store.delete(scope, "s-1")),
        import: await counted(() =>
          store.import(scope, [
            { id: "i-1", doc, entries: [{ seq: 1, entry: { type: "continue", at: 1, submissionId: "x" } }] },
            { id: "i-2", doc, requestId: "r-2", entries: [] },
          ]),
        ),
      }).toEqual({ create: 1, createAgain: 1, read: 1, list: 1, entries: 1, commit: 1, delete: 1, import: 1 });
      recording.reset();
      await store.commit(scope, "s-2", { version: 1, doc, entries: [] });
      expect(statementsOf(recording.statements[0])).toEqual([
        "START TRANSACTION",
        expect.stringMatching(/^UPDATE `motoko_durable_sessions`[^]*motoko_migrations/),
        expect.stringMatching(/^SELECT \(SELECT JSON_ARRAYAGG/),
        "COMMIT",
      ]);
    } finally {
      await opened.close();
    }
  });

  it("refuses an ID or a requestId too long for its index before writing", async () => {
    const opened = await open();
    try {
      const scope = { kind: "agent", name: "long" };
      await expect(opened.store.create(scope, { id: "x".repeat(800), doc })).rejects.toThrow(/too long/);
      await expect(opened.store.create(scope, { id: "s-1", doc, requestId: "é".repeat(800) })).rejects.toThrow(
        /too long/,
      );
      // An import checks every session before it writes any.
      const fits = { id: "s-1", doc, requestId: "r-1", entries: [] };
      await expect(
        opened.store.import(scope, [fits, { id: "s-2", doc, requestId: "x".repeat(759), entries: [] }]),
      ).rejects.toThrow(/too long/);
      expect(await opened.store.list(scope)).toEqual([]);
      expect(await opened.store.import(scope, [fits])).toBe(true);
    } finally {
      await opened.close();
    }
  });

  it("writes nothing of an import once a newer release migrated the database", async () => {
    const opened = await open();
    try {
      const scope = { kind: "agent", name: "newer" };
      const empty = { kind: "agent", name: "newer-empty" };
      await opened.store.create(scope, { id: "s-1", doc });
      const entries = [{ seq: 1, entry: { type: "continue" as const, at: 1, submissionId: "u-1" } }];
      const future = "29991231000000_from_the_future";
      await opened.pool.query(`INSERT INTO ${MIGRATIONS_TABLE} (hash, created_at, name) VALUES ('x', 0, ?)`, [future]);
      // An import of a session the scope holds appends nothing to that session's log either.
      await expect(opened.store.import(scope, [{ id: "s-1", doc, entries }])).rejects.toBeInstanceOf(
        SchemaVersionError,
      );
      await expect(opened.store.import(empty, [{ id: "s-2", doc, entries }])).rejects.toBeInstanceOf(
        SchemaVersionError,
      );
      await opened.pool.query(`DELETE FROM ${MIGRATIONS_TABLE} WHERE name = ?`, [future]);
      expect(await opened.store.entries(scope, "s-1", 0)).toEqual([]);
      expect(await opened.store.list(empty)).toEqual([]);
    } finally {
      await opened.close();
    }
  });

  it("refuses an import on a database an older release migrated, and writes nothing of it", async () => {
    const opened = await open();
    try {
      // A column the import names is one the next release's migration adds.
      await opened.pool.query("ALTER TABLE motoko_durable_sessions DROP COLUMN import_claim");
      const next = await nextRelease(() => import("../src/durable.ts"));
      await expect(
        next
          .createMysqlSessionStore(opened.pool)
          .import({ kind: "agent", name: "older" }, [{ id: "s-1", doc, entries: [] }]),
      ).rejects.toMatchObject({ name: "SchemaVersionError", state: "older" });
      expect((await opened.pool.query("SELECT 1 FROM motoko_durable_sessions"))[0]).toEqual([]);
    } finally {
      await opened.close();
    }
  });

  it("refuses every call on an unmigrated database with a SchemaVersionError", async () => {
    const database = await temporaryDatabase(MYSQL_URL as string);
    const pool = newPool(database.url);
    try {
      const store = createMysqlSessionStore(pool);
      const scope = { kind: "agent", name: "bare" };
      const calls: (() => Promise<unknown>)[] = [
        () => store.create(scope, { id: "s-1", doc }),
        () => store.import(scope, [{ id: "s-1", doc, entries: [] }]),
        () => store.list(scope),
        () => store.read(scope, "s-1"),
        () => store.entries(scope, "s-1", 0),
        () => store.commit(scope, "s-1", { version: 1, doc, entries: [] }),
        () => store.delete(scope, "s-1"),
      ];
      for (const call of calls) await expect(call()).rejects.toBeInstanceOf(SchemaVersionError);
    } finally {
      await pool.end();
      await database.drop();
    }
  });
});

describe("createMysqlSessionStore", () => {
  it("refuses a pool without multipleStatements", async () => {
    const pool = mysql.createPool({ uri: "mysql://root@127.0.0.1:1/none" });
    try {
      expect(() => createMysqlSessionStore(pool)).toThrow(TypeError);
    } finally {
      await pool.end();
    }
  });
});
