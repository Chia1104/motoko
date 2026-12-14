import { describe, it } from "vite-plus/test";

import { registerRecoveryConformance } from "@chia1104/motoko-core/testing";

import { crashablePi } from "../src/testing.ts";

import { durableMemoryHost, memoryPlace } from "./helpers.ts";

registerRecoveryConformance({ describe, it }, "the pi runtime on durableMemoryHost", async (use) => {
  const place = memoryPlace();
  await use(
    crashablePi(
      // It lists every scope of the place as unfinished, so recover() opens them all.
      () => ({
        ...durableMemoryHost(place),
        async *unfinished() {
          for (const key of place.storages.keys()) {
            const [kind, name] = JSON.parse(key) as [string, string];
            yield { kind, name };
          }
        },
      }),
      // An in-process lease has no time to run out, so its holder's death frees it.
      (_scope, lease) => lease.release(),
    ),
  );
});
