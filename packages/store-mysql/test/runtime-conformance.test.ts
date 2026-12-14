import { describe, it } from "vite-plus/test";

import {
  registerRecoveryConformance,
  registerRuntimeConformance,
  registerSnapshotConformance,
} from "@chia1104/motoko-core/testing";
import type { RuntimeConformanceProvider } from "@chia1104/motoko-core/testing";
import { createPiRuntime, processHost } from "@chia1104/motoko-pi";
import { crashablePi } from "@chia1104/motoko-pi/testing";

import { backendFactories, forceExpire } from "./helpers.ts";

// Core's suites on the pi runtime over this store, each case on a database of its own.
for (const factory of backendFactories) {
  describe.skipIf(factory.skip)(`core's suites on ${factory.name}`, () => {
    const pi: RuntimeConformanceProvider = async (use) => {
      const backend = await factory.open();
      try {
        await use((setup) => createPiRuntime({ ...setup, host: processHost(backend.store), ports: {} }));
      } finally {
        await backend.close();
      }
    };

    registerRuntimeConformance({ describe, it }, "the pi runtime", pi);

    registerSnapshotConformance({ describe, it }, "a snapshot of the pi runtime", pi, pi);

    // A crashed process's lease runs out in the database, where the next process finds its scope unfinished.
    registerRecoveryConformance({ describe, it }, "the pi runtime across a crash", async (use) => {
      const backend = await factory.open();
      try {
        await use(
          crashablePi(
            () => processHost(backend.store),
            async (scope) => {
              await forceExpire(backend, scope);
            },
          ),
        );
      } finally {
        await backend.close();
      }
    });
  });
}
