import { describe, it } from "vite-plus/test";

import { scopeKey } from "@chia1104/motoko-core";
import { registerRecoveryConformance } from "@chia1104/motoko-core/testing";

import { createDurableRuntime, memoryDriver, memorySessionStore } from "../src/index.ts";
import type { SessionRef, SessionStore } from "../src/index.ts";

const gone = () => Promise.reject(new Error("The process crashed"));

/** `store` as one process reaches it, which refuses every call once the process crashed. */
function connection(store: SessionStore, crashed: () => boolean): SessionStore {
  return {
    create: (scope, session) => (crashed() ? gone() : store.create(scope, session)),
    import: (scope, sessions) => (crashed() ? gone() : store.import(scope, sessions)),
    list: (scope) => (crashed() ? gone() : store.list(scope)),
    read: (scope, id) => (crashed() ? gone() : store.read(scope, id)),
    entries: (scope, id, after) => (crashed() ? gone() : store.entries(scope, id, after)),
    commit: (scope, id, change) => (crashed() ? gone() : store.commit(scope, id, change)),
    delete: (scope, id) => (crashed() ? gone() : store.delete(scope, id)),
  };
}

registerRecoveryConformance({ describe, it }, "the durable runtime in this process", async (use) => {
  const store = memorySessionStore();
  // The sessions the app's durable engine was given to drive, which it keeps across a crash, as a job queue does.
  const driven = new Map<string, SessionRef>();
  await use((setup) => {
    let crashed = false;
    const driver = memoryDriver((ref) => runtime.advance(ref));
    const runtime = createDurableRuntime({
      ...setup,
      store: connection(store, () => crashed),
      ports: {},
      start(ref) {
        driven.set(JSON.stringify([scopeKey(ref.scope), ref.sessionId]), ref);
        driver.start(ref);
      },
    });
    return {
      runtime: {
        get: (agent, name) => runtime.get(agent, name),
        import: (snapshot) => runtime.import(snapshot),
        async close() {
          await runtime.close();
          await driver.close();
        },
      },
      async crash() {
        crashed = true;
      },
      async recover() {
        for (const ref of driven.values()) driver.start(ref);
      },
    };
  });
});
