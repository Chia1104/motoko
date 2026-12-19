// pi is the app's own dependency: its models, storages and extensions come from it directly.
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";

import { defineAgent, defineDelegate } from "@chia1104/motoko-core";
import type { StorageScope } from "@chia1104/motoko-core";
import { createPiRuntime, inProcessLeases } from "@chia1104/motoko-pi";

/** The tools of the user's own MCP servers, as the app connects them. Not Motoko's. */
declare function mcpTools(scope: StorageScope): Extension;
/** The app's traces of each request, which it keeps per user. Not Motoko's. */
declare function traces(scope: StorageScope): Extension;

const researcher = defineAgent({
  kind: "researcher",
  instructions: "You look things up, and answer in one paragraph.",
  tools: [],
});

const notes = defineAgent({
  kind: "notes",
  instructions: "You manage the user's notes.",
  tools: [
    defineDelegate({ name: "research", description: "Hand a task to the researcher", tier: "read", agent: researcher }),
  ],
  model: { provider: "anthropic", modelId: "claude-sonnet-5" },
});

const models = createModels();
models.setProvider(anthropicProvider()); // reads ANTHROPIC_API_KEY

export const runtime = createPiRuntime({
  agents: [notes],
  host: { wake: { kind: "process" }, lease: inProcessLeases(), storage: async () => new MemoryStorage() },
  models,
  ports: {},
  extensionsFor: (scope) => [
    { extension: createToolSearchExtension(), tier: () => "read" },
    { extension: mcpTools(scope), tier: (name) => (name.startsWith("mcp_github_") ? "network" : undefined) },
    { extension: traces(scope), agents: ["notes", "researcher"] },
  ],
});
