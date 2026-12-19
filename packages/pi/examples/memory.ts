// pi is the app's own dependency: its models, providers and storages come from it directly.
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { StorageScope, ToolContext } from "@chia1104/motoko-core";
import { createPiRuntime, defineContext, inProcessLeases } from "@chia1104/motoko-pi";

// ─── The app's own memory store, here a list per user. ────────────────────────

interface Memories {
  save(scope: StorageScope, fact: string): Promise<void>;
  search(scope: StorageScope, text: string): Promise<readonly string[]>;
  profile(scope: StorageScope): Promise<string | undefined>;
}

const facts = new Map<string, string[]>();
const memories: Memories = {
  async save(scope, fact) {
    facts.set(scope.name, [...(facts.get(scope.name) ?? []), fact]);
  },
  async search(scope, text) {
    const words = text.toLowerCase().split(/\W+/);
    return (facts.get(scope.name) ?? []).filter((fact) => words.some((word) => fact.toLowerCase().includes(word)));
  },
  async profile(scope) {
    return scope.name === "fuchikoma" ? "Fuchikoma is a designer in Lisbon." : undefined;
  },
};

// ─── Definitions: the agent saves memories with a tool of its own. ────────────

interface Ports {
  readonly memories: Memories;
}

const remember = defineTool({
  name: "remember",
  description: "Remember a fact about the user for later conversations",
  tier: "write",
  parameters: z.object({ fact: z.string() }),
  async execute({ fact }, { ports, scope }: ToolContext<Ports>) {
    await ports.memories.save(scope, fact);
    return { text: "Remembered." };
  },
});

const assistant = defineAgent<Ports>({
  kind: "assistant",
  instructions: "You are the user's assistant. Remember what they will want you to know next time.",
  tools: [remember],
  model: { provider: "anthropic", modelId: "claude-sonnet-5" },
});

// ─── The runtime: context reads the memories back. ─────────────────────────────

const models = createModels();
models.setProvider(anthropicProvider()); // reads ANTHROPIC_API_KEY

const runtime = createPiRuntime({
  agents: [assistant],
  host: { wake: { kind: "process" }, lease: inProcessLeases(), storage: async () => new MemoryStorage() },
  models,
  ports: { memories },
  extensionsFor: (scope) => [
    defineContext({
      name: "memory",
      // Before each request: who the user is, and the session's project.
      async system({ session }) {
        const project = session.metadata?.project;
        const profile = await memories.profile(scope);
        return [profile, typeof project === "string" ? `Project: ${project}` : undefined].filter(Boolean).join("\n");
      },
      // Once per message, kept with it: what the user told the agent before that bears on it.
      async input({ text }) {
        const found = await memories.search(scope, text);
        return found.length === 0 ? undefined : found.map((fact) => `- ${fact}`).join("\n");
      },
    }),
  ],
});

const fuchikoma = runtime.get(assistant, "fuchikoma");
const session = fuchikoma.session((await fuchikoma.createSession({ metadata: { project: "Atlas" } })).id);
const { submissionId } = await session.submit({
  text: "What colour scheme do I like?",
  requestId: crypto.randomUUID(),
});
console.log(await session.wait(submissionId));

await runtime.close();
