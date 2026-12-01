import { describe, it } from "vite-plus/test";

import { memorySessionStore } from "../src/index.ts";
import { registerSessionStoreConformance } from "../src/testing.ts";

registerSessionStoreConformance({ describe, it }, "memorySessionStore", (use) => use(memorySessionStore()));
