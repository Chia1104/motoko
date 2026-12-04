import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import pg from "pg";

import { defineAgent } from "@chia1104/motoko-core";
import { createDurableRuntime } from "@chia1104/motoko-durable";
import { createPostgresSessionStore, migrate } from "@chia1104/motoko-store-postgres/durable";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
// At deploy, or with `motoko-store-postgres migrate`. It creates all of this package's tables.
await migrate(pool);

const models = createModels();
models.setProvider(anthropicProvider());

// Every process that serves sessions makes the same runtime over the same pool. A server whose sessions are stepped
// by its engine also passes `start`, its driver, and `live`, a channel that reaches the other processes.
export const runtime = createDurableRuntime({
  agents: [defineAgent({ kind: "assistant", instructions: "You answer briefly.", tools: [] })],
  store: createPostgresSessionStore(pool),
  models,
  defaultModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
  ports: {},
});
