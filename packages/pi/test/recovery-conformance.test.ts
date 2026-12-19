import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Storage } from "@earendil-works/pi-durable";
import { describe, it } from "vite-plus/test";

import { registerRecoveryConformance } from "@chia1104/motoko-core/testing";

import { createPiRuntime } from "../src/index.ts";
import type { Lease, MotokoHost } from "../src/index.ts";

import { durableMemoryHost, memoryPlace } from "./helpers.ts";
import type { MemoryPlace } from "./helpers.ts";

const gone = () => new Error("The process crashed");

/**
 * A host of one process on `place`, which `crash` kills: each lease it holds expires, so another process may take the
 * scope at once, and each storage it opened refuses every call, so nothing it still runs reaches the data. It lists
 * every scope of `place` as unfinished, so `recover()` opens them all.
 */
function crashableHost(place: MemoryPlace): { host: MotokoHost; crash(): Promise<void> } {
  const base = durableMemoryHost(place);
  let crashed = false;
  const leases: { lease: Lease; expired: AbortController }[] = [];
  const connections = new Set<Storage>();
  const host: MotokoHost = {
    wake: base.wake,
    async lease(scope) {
      if (crashed) throw gone();
      const lease = await base.lease(scope);
      const expired = new AbortController();
      leases.push({ lease, expired });
      return {
        signal: AbortSignal.any([lease.signal, expired.signal]),
        release: async (wake) => {
          if (!crashed) await lease.release(wake);
        },
      };
    },
    async storage(scope, lease) {
      if (crashed) throw gone();
      const storage = await base.storage(scope, lease);
      connections.add(storage);
      return new Proxy(storage, {
        get(object, property) {
          const value: unknown = Reflect.get(object, property, object);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (crashed) throw gone();
            if (property === "close") connections.delete(storage);
            return Reflect.apply(value, object, args);
          };
        },
      });
    },
    async *unfinished() {
      for (const key of place.storages.keys()) {
        const [kind, name] = JSON.parse(key) as [string, string];
        yield { kind, name };
      }
    },
  };
  return {
    host,
    async crash() {
      crashed = true;
      // A dead process's connections close with it, and its leases expire.
      for (const storage of connections) await storage.close(BACKGROUND_CONTEXT);
      connections.clear();
      for (const { lease, expired } of leases) {
        expired.abort();
        await lease.release();
      }
    },
  };
}

registerRecoveryConformance({ describe, it }, "the pi runtime on durableMemoryHost", async (use) => {
  const place = memoryPlace();
  await use((setup) => {
    const { host, crash } = crashableHost(place);
    const runtime = createPiRuntime({ ...setup, host, ports: {} });
    return {
      runtime,
      crash,
      async recover() {
        const { held, failed } = await runtime.recover();
        if (held.length > 0 || failed.length > 0) throw new Error(`recover() left ${JSON.stringify({ held, failed })}`);
      },
    };
  });
});
