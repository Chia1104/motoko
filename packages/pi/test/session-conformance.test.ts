import { describe, it } from "vite-plus/test";

import { registerRuntimeConformance } from "@chia1104/motoko-core/testing";

import { createPiRuntime } from "../src/index.ts";

import { durableMemoryHost, memoryPlace } from "./helpers.ts";

// The host keeps each scope's storage in `place`, so a runtime opened again finds what the one before it committed.
registerRuntimeConformance({ describe, it }, "the pi runtime on durableMemoryHost", async (use) => {
  const place = memoryPlace();
  await use((setup) => createPiRuntime({ ...setup, host: durableMemoryHost(place), ports: {} }));
});
