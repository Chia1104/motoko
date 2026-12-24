// pi is the app's own dependency: its models, sandbox, storage and extensions come from it directly.
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import * as z from "zod";

import { defineAgent } from "@chia1104/motoko-core";
import type { ToolContext } from "@chia1104/motoko-core";
import { createPiRuntime, inProcessLeases } from "@chia1104/motoko-pi";
import { definePiTool } from "@chia1104/motoko-pi/tools";

interface Issue {
  readonly id: string;
  readonly title: string;
}

interface Ports {
  readonly tracker: Map<string, string>;
}

// ─── Definitions: pi tools hold no ports either, so a client may import them. ──

// Offered to the model once `tool_search` loads it. Scripts may call it too, and get the issues as data.
const searchIssues = definePiTool({
  name: "search_issues",
  description: "Search the team's open issues by a word in their title.",
  tier: "read",
  replay: "safe",
  lazy: true,
  callers: ["model", "tools"],
  parameters: z.object({ word: z.string() }),
  structuredOutput: z.object({ issues: z.array(z.object({ id: z.string(), title: z.string() })) }),
  async execute({ word }, { ports }: ToolContext<Ports>) {
    const issues: Issue[] = [...ports.tracker]
      .filter(([, title]) => title.toLowerCase().includes(word.toLowerCase()))
      .map(([id, title]) => ({ id, title }));
    return { text: issues.map(({ id, title }) => `#${id} ${title}`).join("\n"), structuredOutput: { issues } };
  },
});

// Never offered to the model: scripts call it, and the gate asks before each call.
const closeIssue = definePiTool({
  name: "close_issue",
  description: "Close an issue.",
  tier: "write",
  callers: ["tools"],
  namespace: { name: "tracker", description: "The team's issue tracker" },
  parameters: z.object({ id: z.string() }),
  async execute({ id }, { ports }: ToolContext<Ports>) {
    ports.tracker.delete(id);
    return { text: `Closed #${id}.` };
  },
});

export const triage = defineAgent<Ports>({
  kind: "triage",
  instructions: "You keep the issue tracker tidy. Write a script to work on many issues at once.",
  tools: [searchIssues, closeIssue],
  policy: { requiresApproval: ["write"] },
  model: { provider: "anthropic", modelId: "claude-sonnet-5" },
});

// ─── The runtime: tool search and code mode are pi's own extensions. ──────────

const models = createModels();
models.setProvider(anthropicProvider()); // reads ANTHROPIC_API_KEY
const sandbox = new CodemodeSandbox();

const runtime = createPiRuntime({
  agents: [triage],
  host: { wake: { kind: "process" }, lease: inProcessLeases(), storage: async () => new MemoryStorage() },
  models,
  ports: {
    tracker: new Map([
      ["1", "Stale: old dashboard"],
      ["2", "Login fails on Safari"],
      ["3", "Stale: beta banner"],
    ]),
  },
  extensionsFor: () => [
    { extension: createToolSearchExtension(), tier: () => "read" },
    { extension: createCodemodeExtension({ sandbox }), tier: () => "exec" },
  ],
});

const fuchikoma = runtime.get(triage, "fuchikoma");
const session = fuchikoma.session((await fuchikoma.createSession()).id);
const { submissionId } = await session.submit({ text: "Close every stale issue", requestId: crypto.randomUUID() });

for await (const { event } of session.events()) {
  // A script's calls are asked about one by one, under the call of the script that made them.
  if (event.type === "approval:request" && event.parentToolCallId !== undefined) {
    await session.approve([{ toolCallId: event.toolCallId, approved: true }]);
  }
  if (event.type === "run:end") break;
}
console.log(await session.wait(submissionId));

await runtime.close();
await sandbox.close();
