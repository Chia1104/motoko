import { describe, it } from "vite-plus/test";

import { registerSnapshotConformance } from "@chia1104/motoko-core/testing";
import type { RuntimeConformanceProvider } from "@chia1104/motoko-core/testing";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";

const inMemory: RuntimeConformanceProvider = async (use) => {
  const store = memorySessionStore();
  await use((setup) => createDurableRuntime({ ...setup, store, ports: {} }));
};

registerSnapshotConformance(
  { describe, it },
  "a snapshot of the durable runtime, into the durable runtime",
  inMemory,
  inMemory,
);
