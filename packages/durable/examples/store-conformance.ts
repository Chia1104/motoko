import { describe, it } from "vite-plus/test";

import { memorySessionStore } from "@chia1104/motoko-durable";
import { registerSessionStoreConformance } from "@chia1104/motoko-durable/testing";

// A store's test: the provider makes an empty store for each case and hands it to `use`. A store that holds a
// connection or a database frees it once `use` settles. This package runs it on its own `memorySessionStore`.
registerSessionStoreConformance({ describe, it }, "memorySessionStore", (use) => use(memorySessionStore()));
