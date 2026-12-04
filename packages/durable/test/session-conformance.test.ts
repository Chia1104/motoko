import { describe, it } from "vite-plus/test";

import { registerRuntimeConformance } from "@chia1104/motoko-core/testing";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";

registerRuntimeConformance({ describe, it }, "the durable runtime in this process", async (setup, use) => {
  const runtime = createDurableRuntime({ ...setup, store: memorySessionStore(), ports: {} });
  try {
    await use(runtime);
  } finally {
    await runtime.close();
  }
});
