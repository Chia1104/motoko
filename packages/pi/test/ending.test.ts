import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Storage, Wake } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent, InstanceClosedError } from "@chia1104/motoko-core";

import type { InstanceReport, MotokoHost } from "../src/index.ts";

import { beforeCommits, durableMemoryHost, eventually, fauxModels, memoryPlace, openRuntime } from "./helpers.ts";

const agent = defineAgent({ kind: "notes", instructions: "You keep notes.", tools: [] });

function runtimeOn(host: MotokoHost, onReport?: (report: InstanceReport) => void) {
  const { models, model } = fauxModels();
  const runtime = openRuntime({
    agents: [agent],
    host,
    models,
    ports: {},
    defaultModel: model,
    ...(onReport !== undefined && { onReport }),
  });
  return runtime;
}

const closedFor = (reason: InstanceClosedError["reason"]) =>
  expect.objectContaining({ name: "InstanceClosedError", reason });

describe("close() while the instance opens", () => {
  it("ends it at once; the open under way releases what it took, and its call fails", async () => {
    const place = memoryPlace();
    const base = durableMemoryHost(place);
    const { promise: storageAsked, resolve: asked } = Promise.withResolvers<void>();
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    const host: MotokoHost = {
      ...base,
      async storage(scope, lease) {
        asked();
        await answered;
        return base.storage(scope, lease);
      },
    };
    const runtime = runtimeOn(host);
    const instance = runtime.get(agent, "c");
    const opening = instance.open();
    await storageAsked;
    expect(instance.state).toBe("opening");
    expect(runtime.inspect().open).toBe(1);

    const closing = instance.close();
    expect(instance.state).toBe("closed");
    expect(runtime.inspect()).toEqual({ open: 0, instances: [expect.objectContaining({ state: "closed" })] });
    answer();
    await expect(opening).rejects.toEqual(closedFor("closed"));
    await closing;
    expect(place.log).toEqual(["acquire notes/c", "release notes/c"]);
    expect([...place.writers.values()]).toEqual([0]);
    expect(runtime.inspect()).toEqual({ open: 0, instances: [] });
    await expect(instance.listSessions()).rejects.toBeInstanceOf(InstanceClosedError);
  });

  it("fails a call waiting on an open past its last check for an end, and nothing it would do happens", async () => {
    const place = memoryPlace();
    const base = durableMemoryHost(place);
    let closing: Promise<void> | undefined;
    let closeNow: () => void = () => undefined;
    const touched: string[] = [];
    const host: MotokoHost = {
      ...base,
      async lease(scope) {
        const lease = await base.lease(scope);
        const listen = lease.signal.addEventListener.bind(lease.signal);
        lease.signal.addEventListener = (...args: Parameters<typeof listen>) => {
          closeNow();
          listen(...args);
        };
        return lease;
      },
      async storage(scope, lease) {
        const storage = await base.storage(scope, lease);
        return new Proxy(storage, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property, target);
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => {
              touched.push(String(property));
              return Reflect.apply(value, target, args);
            };
          },
        }) satisfies Storage;
      },
    };
    const runtime = runtimeOn(host);
    const instance = runtime.get(agent, "r");
    closeNow = () => {
      closeNow = () => undefined;
      closing = instance.close();
    };

    await expect(instance.createSession()).rejects.toEqual(closedFor("closed"));
    await closing;
    expect(touched.at(-1)).toBe("close");
    expect(place.log).toEqual(["acquire notes/r", "release notes/r"]);
    expect(await runtime.get(agent, "r").listSessions()).toEqual([]);
  });
});

describe("a lease lost while the instance is open", () => {
  it("ends it as lease_lost: calls fail, the lease is released, and a fresh handle opens the scope", async () => {
    const place = memoryPlace();
    const base = durableMemoryHost(place);
    let lose: () => void = () => undefined;
    const host: MotokoHost = {
      ...base,
      async lease(scope) {
        const lease = await base.lease(scope);
        const lost = new AbortController();
        lose = () => lost.abort();
        return { signal: lost.signal, release: () => lease.release() };
      },
    };
    const runtime = runtimeOn(host);
    const instance = runtime.get(agent, "l");
    const { id } = await instance.createSession();
    lose();
    expect(instance.state).toBe("lease_lost");
    await expect(instance.listSessions()).rejects.toEqual(closedFor("lease_lost"));
    await eventually(() => runtime.inspect().instances.length === 0);
    expect(place.log).toEqual(["acquire notes/l", "release notes/l"]);

    const fresh = runtime.get(agent, "l");
    expect(fresh).not.toBe(instance);
    expect(await fresh.listSessions()).toMatchObject([{ id }]);
  });
});

describe("a storage that fails while the instance is open", () => {
  it("ends it as failed: calls fail, the runtime lets it go, and its lease is released saying nothing of its work", async () => {
    const place = memoryPlace();
    let failing = false;
    const base = beforeCommits(place, async () => {
      if (failing) throw new Error("disk gone");
    });
    const released: (Wake | undefined)[] = [];
    const host: MotokoHost = {
      ...base,
      async lease(scope) {
        const lease = await base.lease(scope);
        return {
          signal: lease.signal,
          async release(wake) {
            released.push(wake);
            await lease.release();
          },
        };
      },
    };
    const runtime = runtimeOn(host);
    const instance = runtime.get(agent, "f");
    await instance.open();
    failing = true;
    await expect(instance.createSession()).rejects.toThrow();
    await eventually(() => instance.state === "failed");
    await expect(instance.listSessions()).rejects.toEqual(closedFor("failed"));
    await eventually(() => runtime.inspect().instances.length === 0);
    expect(place.log).toEqual(["acquire notes/f", "release notes/f"]);
    expect(released).toEqual([undefined]);

    const healthy = runtime.get(agent, "g");
    await healthy.open();
    await healthy.close();
    expect(released[1]).toMatchObject({ active: false });
  });
});

describe("a storage and a lease that fail as the instance ends", () => {
  it("are reported as close_failed and lease_release_failed, and close() still resolves", async () => {
    const base = durableMemoryHost();
    const reports: InstanceReport[] = [];
    const host: MotokoHost = {
      ...base,
      async lease(scope) {
        const { signal } = await base.lease(scope);
        return {
          signal,
          release: async () => {
            throw new Error("lease table gone");
          },
        };
      },
      async storage() {
        const storage = new MemoryStorage();
        storage.close = async () => {
          throw new Error("disk gone");
        };
        return storage;
      },
    };
    const instance = runtimeOn(host, (report) => reports.push(report)).get(agent, "e");
    await instance.open();
    await instance.close();
    // pi reports the storage that fails to close besides, as its own.
    expect(reports.filter(({ source }) => source === "runtime")).toMatchObject([
      { kind: "close_failed", error: new Error("disk gone") },
      { kind: "lease_release_failed", error: new Error("lease table gone") },
    ]);
  });
});
