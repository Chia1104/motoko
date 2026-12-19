import { describe, it } from "vite-plus/test";

import { registerRecoveryConformance } from "@chia1104/motoko-core/testing";
import { memorySessionStore } from "@chia1104/motoko-durable";
import { crashableDurable } from "@chia1104/motoko-durable/testing";

// One store for each case, which every runtime of the case reaches as a process of one app.
registerRecoveryConformance({ describe, it }, "the durable runtime on memorySessionStore", (use) =>
  use(crashableDurable(memorySessionStore())),
);
