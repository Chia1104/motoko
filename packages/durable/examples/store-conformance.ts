import { describe, it } from "vite-plus/test";

import { memorySessionStore } from "@chia1104/motoko-durable";
import { registerSessionStoreConformance } from "@chia1104/motoko-durable/testing";

registerSessionStoreConformance({ describe, it }, "memorySessionStore", (use) => use(memorySessionStore()));
