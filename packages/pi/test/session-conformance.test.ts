import { describe, it } from "vite-plus/test";

import { registerRuntimeConformance } from "@chia1104/motoko-core/testing";

import { createAgentRuntime } from "../src/index.ts";

import { durableMemoryHost, memoryHost } from "./helpers.ts";

for (const [name, host] of [
  ["memoryHost", memoryHost],
  ["durableMemoryHost", () => durableMemoryHost()],
] as const) {
  registerRuntimeConformance({ describe, it }, `the pi runtime on ${name}`, async (setup, use) => {
    const runtime = createAgentRuntime({ ...setup, host: host(), ports: {} });
    try {
      await use(runtime);
    } finally {
      await runtime.close();
    }
  });
}
