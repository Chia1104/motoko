import { describe, it } from "vite-plus/test";

import { registerSnapshotConformance } from "@chia1104/motoko-core/testing";
import type { RuntimeConformanceProvider } from "@chia1104/motoko-core/testing";
import { createDurableRuntime, memorySessionStore } from "@chia1104/motoko-durable";

import { createPiRuntime } from "../src/index.ts";

import { durableMemoryHost, memoryPlace } from "./helpers.ts";

const pi: RuntimeConformanceProvider = async (use) => {
  const place = memoryPlace();
  await use((setup) => createPiRuntime({ ...setup, host: durableMemoryHost(place), ports: {} }));
};

// A snapshot goes from either runtime to either, so pi's tests hold the pairs with motoko-durable too.
const durable: RuntimeConformanceProvider = async (use) => {
  const store = memorySessionStore();
  await use((setup) => createDurableRuntime({ ...setup, store, ports: {} }));
};

registerSnapshotConformance({ describe, it }, "a snapshot of the pi runtime, into the pi runtime", pi, pi);
registerSnapshotConformance({ describe, it }, "a snapshot of the pi runtime, into the durable runtime", pi, durable);
registerSnapshotConformance({ describe, it }, "a snapshot of the durable runtime, into the pi runtime", durable, pi);
