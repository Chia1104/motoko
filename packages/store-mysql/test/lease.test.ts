import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { EntryId, Storage } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { createMysqlStore, LeaseLostError } from "../src/index.ts";
import type { MysqlLease, MysqlStore } from "../src/index.ts";

import {
  FreezableProxy,
  MYSQL_URL,
  mysqlBackend,
  newPool,
  Recording,
  sleep,
  statements,
  uniqueName,
} from "./helpers.ts";
import type { Backend } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;

const writeEntry = async (storage: Storage, kind: string) =>
  commitWrites(
    storage,
    [{ type: "entry", value: { id: (await storage.mintId()) as EntryId, conversationId: ROOT_CONVERSATION_ID, kind } }],
    context,
  );

const kindsOf = async (storage: Storage) =>
  (
    await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" }, 100, undefined, context)
  ).items.map((entry) => entry.kind);

const reasonOf = (signal: AbortSignal) => (signal.reason as LeaseLostError).reason;

const rooted = async (store: MysqlStore, lease: MysqlLease) => {
  const storage = await store.storage(lease.scope, lease);
  await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
  return storage;
};

describe.skipIf(MYSQL_URL === undefined)("lease on MySQL", () => {
  let backend: Backend;
  beforeAll(async () => {
    backend = await mysqlBackend(MYSQL_URL as string);
  });
  afterAll(async () => {
    await backend?.close();
  });
  const url = () => backend.url;

  it("survives its own connections being killed", async () => {
    const scope = { kind: "agent", name: uniqueName("killed") };
    const pool = newPool(url(), 2, "process-a");
    try {
      const store = createMysqlStore(pool, { ttlMs: 3_000, renewIntervalMs: 200 });
      const lease = await store.lease(scope);
      const storage = await rooted(store, lease);
      await writeEntry(storage, "one");

      const killed = await backend.query<{ id: number }>(
        `SELECT PROCESSLIST_ID AS id FROM performance_schema.session_connect_attrs
          WHERE ATTR_NAME = 'program_name' AND ATTR_VALUE = 'process-a'`,
      );
      expect(killed.length).toBeGreaterThan(0);
      for (const { id } of killed) await backend.query(`KILL CONNECTION ${Number(id)}`);
      await sleep(600);
      expect(lease.signal.aborted).toBe(false);
      await writeEntry(storage, "two");
      expect(await kindsOf(storage)).toEqual(["one", "two"]);
      await lease.release();
    } finally {
      await pool.end();
    }
  });

  it("fences a partitioned writer's in-flight commit that reaches the server after the lease moved", async () => {
    const scope = { kind: "agent", name: uniqueName("partition") };
    const target = new URL(url());
    const proxy = new FreezableProxy(
      target.hostname === "localhost" ? "127.0.0.1" : target.hostname,
      Number(target.port || 3306),
    );
    const proxied = new URL(target);
    proxied.hostname = "127.0.0.1";
    proxied.port = String(await proxy.port);
    const poolA = newPool(proxied.toString(), 2);
    try {
      const recording = new Recording(poolA);
      const storeA = createMysqlStore(recording.client, { ttlMs: 800, renewIntervalMs: 200 });
      const lease = await storeA.lease(scope);
      const storage = await rooted(storeA, lease);
      await writeEntry(storage, "before");

      recording.before = (sql) => {
        if (!statements.commitWrite.test(sql)) return;
        recording.before = undefined;
        proxy.freeze();
      };
      const stale = writeEntry(storage, "stale").catch((error: unknown) => error);
      await vi.waitUntil(() => lease.signal.aborted, 3_000);
      expect(reasonOf(lease.signal)).toBe("unreachable");

      const next = await vi.waitFor(() => backend.store.lease(scope), 3_000);
      const nextStorage = await backend.store.storage(scope, next);
      await writeEntry(nextStorage, "new-holder");

      proxy.thaw();
      const error = await stale;
      expect(error).toBeInstanceOf(LeaseLostError);
      const write = recording.statements.findLastIndex((sql) => statements.commitWrite.test(sql));
      expect(write).toBeGreaterThan(-1);
      expect(recording.statements.slice(write + 1).filter((sql) => statements.commitRead.test(sql))).toEqual([]);
      expect(await kindsOf(nextStorage)).toEqual(["before", "new-holder"]);
      await next.release();
    } finally {
      proxy.thaw();
      await poolA.end();
      await proxy.close();
    }
  });
});
