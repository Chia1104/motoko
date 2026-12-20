// Each test expects that a session stored by an earlier Motoko opens as the root AGENTS.md's stored-data rule says.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { configure, createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";

import { createPiRuntime } from "../src/index.ts";
import type { PiRuntime } from "../src/index.ts";

import { durableMemoryHost, fauxModels, memoryPlace } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;
const agent = defineAgent({ kind: "notes", instructions: "You keep notes.", tools: [] });

/** The sessions document as version 2 stored it, before a record kept its `tools` selection. */
const SessionsDocV2 = defineDoc<{
  sessions: Record<string, { createdAt: number; updatedAt: number }>;
  erasing: number[];
}>({
  kind: "runtime.sessions",
  version: 2,
  scope: "session",
  initial: () => ({ sessions: {}, erasing: [] }),
  checkpointWhen: () => false,
});

const tool = (name: string) =>
  defineTool({
    name,
    description: name,
    tier: "read",
    parameters: z.object({}),
    execute: async () => ({ text: name }),
  });

/** The sessions document as version 1 stored it, before a session had a budget. */
const SessionsDocV1 = defineDoc<{
  sessions: Record<string, { createdAt: number; updatedAt: number }>;
  erasing: number[];
}>({
  kind: "runtime.sessions",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {}, erasing: [] }),
  checkpointWhen: () => false,
});

const runtimes: PiRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

describe("the sessions document", () => {
  it("opens a session stored at version 1, which takes a budget like any other", async () => {
    const place = memoryPlace();
    const models = fauxModels();
    const scope = { kind: agent.kind, name: "alice" };
    const host = durableMemoryHost(place);
    const lease = await host.lease(scope);
    const storage = await host.storage(scope, lease);
    const harness = await Harness.open(storage, { models: models.models, registry: createRegistry() }, context);
    const sessionId = await harness.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await configure(tx, id, { model: models.model });
      const doc = await tx.doc(SessionsDocV1);
      doc.sessions[String(id)] = { createdAt: 1, updatedAt: 1 };
      return String(id);
    }, context);
    await harness.close(context);
    await lease.release();

    const reopened = createPiRuntime({
      agents: [agent],
      host: durableMemoryHost(place),
      models: models.models,
      ports: {},
      defaultModel: models.model,
    });
    runtimes.push(reopened);
    const instance = reopened.get(agent, "alice");
    expect(await instance.listSessions()).toEqual([{ id: sessionId, createdAt: 1, updatedAt: 1, status: "idle" }]);
    const session = instance.session(sessionId);
    await session.configure({ budget: { maxTokens: 10 } });
    expect((await session.settings()).budget).toEqual({ maxTokens: 10 });
  });

  it("opens a session stored at version 2 with the filter pi-durable kept, so a tool its agent gains is offered", async () => {
    const place = memoryPlace();
    const models = fauxModels();
    const scope = { kind: "notes", name: "bob" };
    const host = durableMemoryHost(place);
    const lease = await host.lease(scope);
    const storage = await host.storage(scope, lease);
    const harness = await Harness.open(storage, { models: models.models, registry: createRegistry() }, context);
    const sessionId = await harness.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      // SAFETY: pi-durable keeps a filter's tools by name, so a name is all it reads of one.
      await configure(tx, id, { model: models.model, tools: { remove: [{ name: "b" } as ToolRegistration] } });
      const doc = await tx.doc(SessionsDocV2);
      doc.sessions[String(id)] = { createdAt: 1, updatedAt: 1 };
      return String(id);
    }, context);
    await harness.close(context);
    await lease.release();

    const grown = defineAgent({
      kind: "notes",
      instructions: "You keep notes.",
      tools: [tool("a"), tool("b"), tool("c")],
    });
    const reopened = createPiRuntime({
      agents: [grown],
      host: durableMemoryHost(place),
      models: models.models,
      ports: {},
      defaultModel: models.model,
    });
    runtimes.push(reopened);
    expect((await reopened.get(grown, "bob").session(sessionId).settings()).tools).toEqual(["a", "c"]);
  });
});
