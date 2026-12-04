import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import mysql from "mysql2/promise";

import { defineAgent } from "@chia1104/motoko-core";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import { createMysqlSessionStore, migrate } from "@chia1104/motoko-store-mysql/durable";

// A pool for Motoko alone, as the lease store's: each write goes as one multi-statement transaction.
const pool = mysql.createPool({
  uri: process.env.DATABASE_URL ?? "mysql://localhost/app",
  connectionLimit: 10,
  multipleStatements: true,
});
// At deploy, or with `motoko-store-mysql migrate`. It creates all of this package's tables.
await migrate(pool);

const models = createModels();
models.setProvider(anthropicProvider());

// Every process that serves sessions makes the same runtime over the same database. A server whose sessions are
// stepped by its engine also passes `start`, its driver, and `live`, a channel that reaches the other processes.
export const runtime = createDurableRuntime({
  agents: [defineAgent({ kind: "assistant", instructions: "You answer briefly.", tools: [] })],
  store: createMysqlSessionStore(pool),
  models,
  defaultModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
  ports: {},
});
