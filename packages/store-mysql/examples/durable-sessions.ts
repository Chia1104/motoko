import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import mysql from "mysql2/promise";

import { defineAgent } from "@chia1104/motoko-core";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import { createMysqlSessionStore, migrate } from "@chia1104/motoko-store-mysql/durable";

const pool = mysql.createPool({
  uri: process.env.DATABASE_URL ?? "mysql://localhost/app",
  connectionLimit: 10,
  multipleStatements: true,
});
await migrate(pool);

const models = createModels();
models.setProvider(anthropicProvider());

export const runtime = createDurableRuntime({
  agents: [defineAgent({ kind: "assistant", instructions: "You answer briefly.", tools: [] })],
  store: createMysqlSessionStore(pool),
  models,
  defaultModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
  ports: {},
});
