import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

import { defineAgent } from "@chia1104/motoko-core";
import { sqliteStore } from "@chia1104/motoko-node";
import { createPiRuntime, processHost } from "@chia1104/motoko-pi";

const assistant = defineAgent({
  kind: "assistant",
  instructions: "You are a helpful assistant.",
  tools: [],
  model: { provider: "openai", modelId: "gpt-6-sol" },
});

const models = createModels();
models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

// One SQLite file per instance: ./data/assistant/fuchikoma.sqlite
const host = processHost(sqliteStore({ directory: "./data" }));
const runtime = createPiRuntime({ agents: [assistant], host, models, ports: {} });

try {
  const fuchikoma = runtime.get(assistant, "fuchikoma");
  const session = fuchikoma.session((await fuchikoma.createSession()).id);
  const { submissionId } = await session.submit({ text: "What can you help me with?", requestId: crypto.randomUUID() });
  // Give up waiting after a minute. The run itself goes on until the runtime closes.
  const outcome = await session.wait(submissionId, { signal: AbortSignal.timeout(60_000) });
  console.log(outcome.status === "answered" ? outcome.text : `No answer: ${outcome.reason}`);
} finally {
  await runtime.close();
}
