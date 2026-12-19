import { describe, it } from "vite-plus/test";

import { registerRuntimeConformance } from "@chia1104/motoko-core/testing";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";

registerRuntimeConformance({ describe, it }, "the durable runtime in this process", async (use) => {
  const store = memorySessionStore();
  await use((setup) => createDurableRuntime({ ...setup, store, ports: {} }));
});
