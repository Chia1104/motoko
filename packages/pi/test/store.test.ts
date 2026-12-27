import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { EntryId, StorageWrite } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { processLeases } from "../src/index.ts";
import { commitBatches, createSharedStore, LeaseLostError } from "../src/store/index.ts";
import type { CommitGuard, CommitPlan, CommitPort, FencedLease, StoreDialect } from "../src/store/index.ts";
import { retry } from "../src/store/retry.ts";

function fakeDialect(): StoreDialect<MemoryStorage> {
  let nextToken = 0;
  return {
    name: "fake-store",
    defaultHolder: "test-host",
    async acquire() {
      return { scopeId: 1, token: ++nextToken };
    },
    async renew(leases) {
      return leases.map((lease) => ({ ...lease, leaseToken: lease.token, held: true }));
    },
    async release() {
      return undefined;
    },
    async open() {
      return new MemoryStorage();
    },
    async unfinished() {
      return [];
    },
    async erase() {
      return true;
    },
    async deleteScope() {
      return false;
    },
    async checkSchema() {
      return undefined;
    },
  };
}

function connectionReset(): Error {
  return Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
}

const isReset = (error: unknown) => (error as { code?: string } | null)?.code === "ECONNRESET";

const entryWrite = (id: number, kind: string): readonly StorageWrite[] => [
  { type: "entry", value: { id: id as EntryId, conversationId: ROOT_CONVERSATION_ID, kind } },
];

describe("createSharedStore validation", () => {
  it("validates its options and the lease a storage is opened with", async () => {
    const dialect = fakeDialect();
    expect(() => createSharedStore(dialect, { ttlMs: 50 })).toThrow(/ttlMs/);
    // `setTimeout` runs a longer delay at once, so the lease would be lost as soon as it is taken.
    expect(() => createSharedStore(dialect, { ttlMs: 30 * 24 * 60 * 60 * 1_000 })).toThrow(/ttlMs/);
    expect(() => createSharedStore(dialect, { ttlMs: 1_000, renewIntervalMs: 1_000 })).toThrow(/renewIntervalMs/);
    expect(() => createSharedStore(dialect, { attempts: 0 })).toThrow(/attempts/);

    const store = createSharedStore(dialect);
    const scope = { kind: "notes", name: "a" };
    const lease = await store.lease(scope);
    try {
      await expect(store.storage({ kind: "notes", name: "b" }, lease)).rejects.toThrow(/The lease is for scope/);
      const foreign = await processLeases(scope);
      try {
        await expect(store.storage(scope, foreign as unknown as FencedLease)).rejects.toThrow(
          /must come from store\.lease\(\)/,
        );
      } finally {
        await foreign.release();
      }
    } finally {
      await lease.release();
    }
  });
});

describe("lease renewal", () => {
  const TTL = 30_000;
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("goes on for every lease while one renewal hangs, and takes nothing back when that one returns late", async () => {
    const dialect = fakeDialect();
    const hung = Promise.withResolvers<void>();
    let renewals = 0;
    const store = createSharedStore(
      {
        ...dialect,
        async renew(leases, ttlMs) {
          renewals += 1;
          if (renewals === 1) await hung.promise;
          return dialect.renew(leases, ttlMs);
        },
      },
      { ttlMs: TTL },
    );
    const before = await store.lease({ kind: "notes", name: "before" });
    await vi.advanceTimersByTimeAsync(TTL / 2);
    const during = await store.lease({ kind: "notes", name: "during" });
    await vi.advanceTimersByTimeAsync(TTL * 2);
    hung.resolve();
    await vi.advanceTimersByTimeAsync(TTL / 6);
    expect([before.signal.aborted, during.signal.aborted]).toEqual([false, false]);
    await Promise.all([before.release(), during.release()]);
  });

  it("ends a lease it never reached the database for with its last error as the cause", async () => {
    const refused = new Error("password authentication failed");
    const store = createSharedStore({ ...fakeDialect(), renew: () => Promise.reject(refused) }, { ttlMs: TTL });
    const lease = await store.lease({ kind: "notes", name: "a" });
    await vi.advanceTimersByTimeAsync(TTL);
    expect(lease.signal.reason).toMatchObject({ reason: "unreachable", cause: refused });
  });
});

describe("commitBatches transient failures", () => {
  async function leaseFor() {
    const store = createSharedStore(fakeDialect(), { ttlMs: 60_000, renewIntervalMs: 59_000 });
    return store.lease({ kind: "notes", name: "a" });
  }

  function statePort(options: { onWrite: (guard: CommitGuard, plan: CommitPlan) => Promise<"stored"> }) {
    const state = { nextSeq: 1, nextId: 1, leaseToken: 1 };
    const port: CommitPort = {
      async read() {
        return { ...state, claims: [], documents: [], versions: [], current: [] };
      },
      async readSource() {
        return () => undefined;
      },
      write: options.onWrite,
      isTransientError: isReset,
    };
    return { state, port };
  }

  it("resolves a write whose connection failed after it took effect, and stores it once", async () => {
    const lease = await leaseFor();
    let writes = 0;
    const { state, port } = statePort({
      async onWrite(guard) {
        writes += 1;
        state.nextSeq = guard.nextSeq;
        throw connectionReset();
      },
    });
    try {
      const result = await commitBatches(port, lease, 3, [entryWrite(1, "once")], () => 0);
      expect(result.seqs).toEqual([1]);
      expect(writes).toBe(1);
    } finally {
      await lease.release();
    }
  });

  it("sends a write again whose connection failed before it took effect", async () => {
    const lease = await leaseFor();
    let writes = 0;
    const { state, port } = statePort({
      async onWrite(guard) {
        writes += 1;
        if (writes === 1) throw connectionReset();
        state.nextSeq = guard.nextSeq;
        return "stored";
      },
    });
    try {
      const result = await commitBatches(port, lease, 3, [entryWrite(1, "resent")], () => 0);
      expect(result.seqs).toEqual([1]);
      expect(writes).toBe(2);
    } finally {
      await lease.release();
    }
  });

  it("never counts an unknown outcome as stored once another holder took the lease, even at the same seq", async () => {
    const lease = await leaseFor();
    const { state, port } = statePort({
      async onWrite(guard) {
        state.nextSeq = guard.nextSeq;
        state.leaseToken = lease.token + 1;
        throw connectionReset();
      },
    });
    try {
      const error = await commitBatches(port, lease, 3, [entryWrite(1, "stale")], () => 0).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(LeaseLostError);
      expect((error as LeaseLostError).reason).toBe("taken");
      expect(lease.signal.aborted).toBe(true);
    } finally {
      await lease.release();
    }
  });

  it("rejects with the connection error once its attempts are used up", async () => {
    const lease = await leaseFor();
    let writes = 0;
    const { port } = statePort({
      async onWrite() {
        writes += 1;
        throw connectionReset();
      },
    });
    try {
      await expect(commitBatches(port, lease, 2, [entryWrite(1, "lost")], () => 0)).rejects.toMatchObject({
        code: "ECONNRESET",
      });
      expect(writes).toBe(2);
    } finally {
      await lease.release();
    }
  });

  it("retries an idempotent read whose connection failed", async () => {
    let reads = 0;
    const value = await retry(3, isReset, async () => {
      reads += 1;
      if (reads === 1) throw connectionReset();
      return "ok";
    });
    expect(value).toBe("ok");
    expect(reads).toBe(2);
  });
});
