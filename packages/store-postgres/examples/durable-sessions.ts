import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import pg from "pg";

import { defineAgent } from "@chia1104/motoko-core";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import { createPostgresSessionStore, migrate } from "@chia1104/motoko-store-postgres/durable";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await migrate(pool);

const models = createModels();
models.setProvider(anthropicProvider());

export const runtime = createDurableRuntime({
  agents: [defineAgent({ kind: "assistant", instructions: "You answer briefly.", tools: [] })],
  store: createPostgresSessionStore(pool),
  models,
  defaultModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
  ports: {},
});
