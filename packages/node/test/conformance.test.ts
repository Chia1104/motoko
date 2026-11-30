import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { processHost } from "@chia1104/motoko-core";
import { registerHostConformance } from "@chia1104/motoko-core/testing";

import { sqliteStorage, sqliteStore } from "../src/index.ts";

registerHostConformance({ describe, expect, it }, "processHost on SQLite", async (use) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-runtime-conformance-"));
  try {
    await use(processHost({ storage: sqliteStorage({ directory }) }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

registerHostConformance({ describe, expect, it }, "sqliteStore", async (use) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-runtime-conformance-"));
  try {
    await use(processHost(sqliteStore({ directory })));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

registerHostConformance({ describe, expect, it }, "sqliteStore with a table prefix", async (use) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-runtime-conformance-"));
  try {
    await use(processHost(sqliteStore({ directory, sqlite: { prefix: "pi_" } })));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
