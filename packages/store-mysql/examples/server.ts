import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import mysql from "mysql2/promise";

import { defineAgent, LeaseHeldError } from "@chia1104/motoko-core";
import { createPiRuntime, processHost } from "@chia1104/motoko-pi";
import { createMysqlStore, migrate } from "@chia1104/motoko-store-mysql";

const assistant = defineAgent({
  kind: "assistant",
  instructions: "You are a helpful assistant.",
  tools: [],
  model: { provider: "openai", modelId: "gpt-6-sol" },
});

const models = createModels();
models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const leaseTtlMs = 30_000;

const pool = mysql.createPool({
  uri: process.env.DATABASE_URL ?? "mysql://localhost/app",
  connectionLimit: 10,
  multipleStatements: true,
});
await migrate(pool);

const runtime = createPiRuntime({
  agents: [assistant],
  host: processHost(createMysqlStore(pool, { ttlMs: leaseTtlMs })),
  models,
  ports: {},
  closeIdleAfterMs: 5 * 60_000,
});

await runtime.recover();
// It rejects while the database cannot be reached; the next one tries again.
const recovering = setInterval(() => void runtime.recover().catch((error) => console.error(error)), leaseTtlMs);

process.on("SIGTERM", () => {
  clearInterval(recovering);
  void runtime.close().then(() => pool.end());
});

const instance = runtime.get(assistant, "user-42");
try {
  await instance.open();
} catch (error) {
  if (error instanceof LeaseHeldError) throw new Error("Another process serves user-42");
  throw error;
}

const [existing] = await instance.listSessions();
const session = instance.session(existing?.id ?? (await instance.createSession()).id);
await session.submit({ text: "What can you do?", requestId: "msg-1" });

for await (const { event } of session.events()) {
  if (event.type === "assistant:delta") process.stdout.write(event.delta);
  if (event.type === "run:end") break;
}
