// pi-ai is the app's own dependency: its models and providers come from it directly.
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { ToolContext } from "@chia1104/motoko-core";
import { createDurableRuntime, memorySessionStore } from "@chia1104/motoko-durable";

interface NotesPorts {
  readonly notes: Map<string, string>;
}

const readNote = defineTool({
  name: "read_note",
  description: "Read a note by its key",
  tier: "read",
  replay: "safe", // reading twice duplicates nothing
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<NotesPorts>) {
    return { text: ports.notes.get(key) ?? "(no such note)" };
  },
});

const writeNote = defineTool({
  name: "write_note",
  description: "Write a note",
  tier: "write", // the policy below makes it wait for an operator's decision
  parameters: z.object({ key: z.string(), text: z.string() }),
  async execute({ key, text }, { ports }: ToolContext<NotesPorts>) {
    ports.notes.set(key, text);
    return { text: `Saved ${key}` };
  },
});

const notesAgent = defineAgent({
  kind: "notes",
  instructions: "You keep the user's notes.",
  tools: [readNote, writeNote],
  policy: { requiresApproval: ["write"] },
});

const models = createModels();
models.setProvider(anthropicProvider());

// Without `start`, the runtime steps each session in this process with `memoryDriver`. A server passes its own
// `SessionStore`, such as store-postgres's, and its own driver.
const runtime = createDurableRuntime({
  agents: [notesAgent],
  store: memorySessionStore(),
  models,
  defaultModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
  ports: { notes: new Map<string, string>() },
});

const instance = runtime.get(notesAgent, "user-42");
const { id } = await instance.createSession();
const session = instance.session(id);
await session.submit({ text: "Note that the meeting moved to 3pm.", requestId: crypto.randomUUID() });

for await (const { event } of session.events()) {
  if (event.type === "approval:request") {
    await session.approve([{ toolCallId: event.toolCallId, approved: true }]);
  }
  if (event.type === "assistant:end") console.log(event.text);
  if (event.type === "run:end") break;
}
await runtime.close();
