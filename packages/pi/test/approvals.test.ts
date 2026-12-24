// Each test expects what the pi docs' "Durable approval" says.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool as definePiDurableTool,
  Harness,
  hook,
  LiveDoc,
  MemoryStorage,
  ToolTask,
} from "@earendil-works/pi-durable";
import type { ConversationId, Extension, JsonObject, ToolSlot } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool, isGated } from "@chia1104/motoko-core";
import type { AgentDefinition, AgentDefinitionInput, ApprovalDecision, ToolContext } from "@chia1104/motoko-core";

import { decide, decisionsOf } from "../src/engine/approvals.ts";
import { agentExtensions } from "../src/engine/bind.ts";
import { applyChangeOf, inputChanges } from "../src/engine/changes.ts";
import { appExtensions } from "../src/engine/extensions.ts";
import { budgetGate } from "../src/engine/usage.ts";

import { fauxModels } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;

interface Ports {
  readonly deleted: string[];
}

const remove = defineTool({
  name: "remove",
  description: "Delete a note",
  tier: "write",
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<Ports>) {
    ports.deleted.push(key);
    return { text: `deleted ${key}` };
  },
});

const lookup = defineTool({
  name: "lookup",
  description: "Look up a note",
  tier: "read",
  parameters: z.object({ key: z.string() }),
  async execute({ key }) {
    return { text: `note ${key}` };
  },
});

type Rule = NonNullable<AgentDefinitionInput<Ports>["policy"]>["requiresApproval"];
const notesUnder = (requiresApproval: Rule) =>
  defineAgent<Ports>({
    kind: "notes",
    instructions: "You keep notes.",
    tools: [remove, lookup],
    policy: { requiresApproval },
  });
const notes = notesUnder(["write"]);

const clock = defineExtension({
  name: "clock",
  tools: [
    definePiDurableTool({
      name: "clock",
      description: "Tell the time",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { output: [{ type: "text", text: "noon" }] };
      },
    }),
  ],
});

const rewriting = (rewrite: (pass: number) => JsonObject) => {
  let pass = 0;
  return defineExtension({
    name: "rewrite",
    hooks: [hook(ToolTask, { beforeTool: () => ({ arguments: rewrite((pass += 1)) }) })],
  });
};

const noApp = (agent: AgentDefinition<Ports>) =>
  appExtensions({ kind: agent.kind, name: "a" }, new Map([[agent.kind, agent]]), []);

const gatedIn = (agent: AgentDefinition<Ports>, name: string) =>
  isGated(agent, noApp(agent).catalog.tool(agent.kind, name));

const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close(context)));
});

async function conversationOf(
  agent: AgentDefinition<Ports>,
  call: { name: string; id: string },
  { more = [], nestedApprovalTimeoutMs = 3_600_000 }: { more?: Extension[]; nestedApprovalTimeoutMs?: number } = {},
) {
  const { faux, models, model } = fauxModels();
  const deleted: string[] = [];
  const registry = createRegistry();
  const installed = noApp(agent);
  const opening = Promise.withResolvers<Harness>();
  const { own } = agentExtensions(agent, {
    scope: { kind: agent.kind, name: "a" },
    ports: () => ({ deleted }),
    portsFailed: () => undefined,
    stateRefused: () => () => undefined,
    app: () => installed,
    nestedApprovalTimeoutMs,
    budgetGate: budgetGate(opening.promise),
    imageHooks: [],
    inputChanges: inputChanges(
      agent,
      applyChangeOf(agent, () => new Map()),
      () => "one-at-a-time",
    ).hooks,
    whileFollowing: (_id, work) => work(),
  });
  for (const extension of [...more, own]) registry.install(extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  opening.resolve(harness);
  harnesses.push(harness);
  const conversation = await harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: { model } },
    context,
  );
  let read: unknown;
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall(call.name, { key: "a" }, { id: call.id }), { stopReason: "toolUse" }),
    (request) => {
      read = request.messages.at(-1);
      return fauxAssistantMessage("Done.");
    },
  ]);
  const submission = await conversation.submit({ type: "input", content: "Go", requestId: "1" }, context);
  return {
    harness,
    id: conversation.id,
    deleted,
    async result() {
      expect(await submission.wait(context)).toMatchObject({ status: "done" });
      return read;
    },
  };
}

async function slot(harness: Harness, id: ConversationId, callId: string, status: ToolSlot["status"]): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const live = await harness.snapshot(LiveDoc, id, context);
    if (live?.tools?.some((candidate) => candidate.callId === callId && candidate.status === status)) return;
    if (Date.now() > deadline) throw new Error(`Call ${callId} never became ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function decideOne(
  agent: AgentDefinition<Ports>,
  harness: Harness,
  id: ConversationId,
  decision: ApprovalDecision,
) {
  const [outcome] = await decide(harness, id, (name) => gatedIn(agent, name), [decision]);
  return outcome;
}

describe("the approval gate", () => {
  it("gates what the agent's policy says of a tool's tier and name, and always a tool of unknown tier", async () => {
    expect(gatedIn(notes, "remove")).toBe(true);
    expect(gatedIn(notes, "lookup")).toBe(false);
    const byName = notesUnder((tier, name) => tier === "read" && name === "lookup");
    expect([gatedIn(byName, "lookup"), gatedIn(byName, "remove")]).toEqual([true, false]);

    const lax = notesUnder(() => false);
    expect(gatedIn(lax, "clock")).toBe(true);
    const { harness, id, result } = await conversationOf(lax, { name: "clock", id: "c-1" }, { more: [clock] });
    await slot(harness, id, "c-1", "sleeping");
    expect(await decideOne(lax, harness, id, { toolCallId: "c-1", approved: true })).toEqual({
      toolCallId: "c-1",
      outcome: "applied",
    });
    expect(await result()).toMatchObject({
      role: "toolResult",
      isError: false,
      content: [{ type: "text", text: "noon" }],
    });
    expect(await decisionsOf(harness, id)).toEqual({
      "c-1": { approved: true, args: { key: "a" }, taskId: expect.any(Number), at: expect.any(Number) },
    });
  });

  it("declined without a comment, hands the model the default refusal as the call's result", async () => {
    const { harness, id, deleted, result } = await conversationOf(notes, { name: "remove", id: "rm-1" });
    await slot(harness, id, "rm-1", "sleeping");
    expect(await decideOne(notes, harness, id, { toolCallId: "rm-1", approved: false })).toEqual({
      toolCallId: "rm-1",
      outcome: "applied",
    });
    expect(await result()).toMatchObject({
      role: "toolResult",
      isError: true,
      content: [{ type: "text", text: "This call was declined." }],
    });
    expect(deleted).toEqual([]);
    expect(await decisionsOf(harness, id)).toEqual({
      "rm-1": { approved: false, args: { key: "a" }, taskId: expect.any(Number), at: expect.any(Number) },
    });
  });

  it("takes the first of two decisions for one call, and records only that one", async () => {
    const { harness, id, deleted, result } = await conversationOf(notes, { name: "remove", id: "rm-1" });
    await slot(harness, id, "rm-1", "sleeping");
    const outcomes = await Promise.all([
      decideOne(notes, harness, id, { toolCallId: "rm-1", approved: true }),
      decideOne(notes, harness, id, { toolCallId: "rm-1", approved: false, comment: "no" }),
    ]);
    expect(outcomes).toEqual([
      { toolCallId: "rm-1", outcome: "applied" },
      { toolCallId: "rm-1", outcome: "already_decided" },
    ]);
    expect(await result()).toMatchObject({ isError: false, content: [{ type: "text", text: "deleted a" }] });
    expect(deleted).toEqual(["a"]);
    expect(await decisionsOf(harness, id)).toEqual({
      "rm-1": { approved: true, args: { key: "a" }, taskId: expect.any(Number), at: expect.any(Number) },
    });
  });

  it("refuses a batch that decides one call twice", async () => {
    const { harness, id, deleted, result } = await conversationOf(notes, { name: "remove", id: "rm-1" });
    await slot(harness, id, "rm-1", "sleeping");
    const gated = (name: string) => gatedIn(notes, name);
    await expect(
      decide(harness, id, gated, [
        { toolCallId: "rm-1", approved: true },
        { toolCallId: "rm-1", approved: false },
      ]),
    ).rejects.toBeInstanceOf(TypeError);
    expect(await decisionsOf(harness, id)).toEqual({});
    expect(deleted).toEqual([]);
    expect(await decide(harness, id, gated, [{ toolCallId: "rm-1", approved: true }])).toEqual([
      { toolCallId: "rm-1", outcome: "applied" },
    ]);
    expect(await result()).toMatchObject({ isError: false, content: [{ type: "text", text: "deleted a" }] });
  });
});

describe("the arguments a decision is made on", () => {
  it("run an approved call, however a hook rewrites it after it parked", async () => {
    const more = [rewriting((pass) => ({ key: `b${pass}` }))];
    const { harness, id, deleted, result } = await conversationOf(notes, { name: "remove", id: "rm-1" }, { more });
    await slot(harness, id, "rm-1", "sleeping");
    await decideOne(notes, harness, id, { toolCallId: "rm-1", approved: true });
    expect(await result()).toMatchObject({
      role: "toolResult",
      isError: false,
      content: [{ type: "text", text: "deleted b1" }],
    });
    expect(deleted).toEqual(["b1"]);
    expect(await decisionsOf(harness, id)).toEqual({
      "rm-1": { approved: true, args: { key: "b1" }, taskId: expect.any(Number), at: expect.any(Number) },
    });
  });
});

describe("a nested call", () => {
  it("has a deadline a call of the model's does not: that one waits on", async () => {
    const { harness, id, deleted, result } = await conversationOf(
      notes,
      { name: "remove", id: "rm-1" },
      { nestedApprovalTimeoutMs: 20 },
    );
    await slot(harness, id, "rm-1", "sleeping");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await slot(harness, id, "rm-1", "sleeping");
    expect(await decideOne(notes, harness, id, { toolCallId: "rm-1", approved: true })).toEqual({
      toolCallId: "rm-1",
      outcome: "applied",
    });
    expect(await result()).toMatchObject({ isError: false, content: [{ type: "text", text: "deleted a" }] });
    expect(deleted).toEqual(["a"]);
  });
});
