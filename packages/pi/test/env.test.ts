// Each test expects what the pi docs' "The runtime" says.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool as definePiDurableTool } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent, modelCallId } from "@chia1104/motoko-core";
import type { StorageScope } from "@chia1104/motoko-core";
import type { StreamItem } from "@chia1104/motoko-wire";

import type { PiRuntime } from "../src/index.ts";

import { durableMemoryHost, fauxModels, isRunEnd, memoryPlace, openRuntime, readUntil } from "./helpers.ts";

const agent = defineAgent({ kind: "coder", instructions: "You code.", tools: [] });

const where = defineExtension({
  name: "where",
  tools: [
    definePiDurableTool({
      name: "where",
      description: "The working directory",
      parameters: { type: "object", properties: {} },
      async execute(_args, api) {
        const cwd = api.env?.cwd ?? null;
        return { output: [{ type: "text", text: String(cwd) }], details: { cwd } };
      },
    }),
  ],
});

const envAt = (cwd: string) => ({ id: "test", cwd }) as Partial<ExecutionEnv> as ExecutionEnv;

describe("execution environment", () => {
  it("resolves `envFor` each time an instance opens, and hands what it builds to the instance's tools", async () => {
    const place = memoryPlace();
    const { faux, models, model } = fauxModels();
    const opens: StorageScope[] = [];
    const start = () =>
      openRuntime({
        agents: [agent],
        host: durableMemoryHost(place),
        models,
        ports: {},
        defaultModel: model,
        envFor: (scope) => {
          opens.push(scope);
          const cwd = `/work/${scope.name}/${opens.length}`;
          return () => envAt(cwd);
        },
        extensionsFor: () => [{ extension: where, tier: () => "read" }],
      });
    const ask = async (runtime: PiRuntime, name: string, sessionId: string | undefined, given: string) => {
      const instance = runtime.get(agent, name);
      const id = sessionId ?? (await instance.createSession()).id;
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("where", {}, { id: given }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Done."),
      ]);
      const session = instance.session(id);
      await session.submit({ text: "Where?", requestId: given });
      const ended = ({ event }: StreamItem) => event.type === "tool:end" && modelCallId(event.toolCallId) === given;
      const items = await readUntil(session, (event, read) => isRunEnd(event) && read.some(ended));
      return { id, end: items.find(ended)?.event };
    };

    const first = start();
    const alice = await ask(first, "alice", undefined, "w-1");
    const bob = await ask(first, "bob", undefined, "w-2");
    expect(alice.end).toMatchObject({ toolName: "where", status: "ok", details: { cwd: "/work/alice/1" } });
    expect(bob.end).toMatchObject({ status: "ok", details: { cwd: "/work/bob/2" } });
    await first.close();

    expect((await ask(start(), "alice", alice.id, "w-3")).end).toMatchObject({
      status: "ok",
      details: { cwd: "/work/alice/3" },
    });
    expect(opens).toEqual([
      { kind: "coder", name: "alice" },
      { kind: "coder", name: "bob" },
      { kind: "coder", name: "alice" },
    ]);
  });

  it("gives a tool no environment without `envFor`", async () => {
    const { faux, models, model } = fauxModels();
    const runtime = openRuntime({
      agents: [agent],
      host: durableMemoryHost(),
      models,
      ports: {},
      defaultModel: model,
      extensionsFor: () => [{ extension: where, tier: () => "read" }],
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("where", {}, { id: "w-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ]);
    const instance = runtime.get(agent, "alice");
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Where?", requestId: "1" });
    const items = await readUntil(session, isRunEnd);
    expect(items.find((item) => item.event.type === "tool:end")?.event).toMatchObject({ details: { cwd: null } });
  });

  it("fails the open when `envFor` throws", async () => {
    const { models, model } = fauxModels();
    const runtime = openRuntime({
      agents: [agent],
      host: durableMemoryHost(),
      models,
      ports: {},
      defaultModel: model,
      envFor: () => {
        throw new Error("No workspace for alice");
      },
    });
    await expect(runtime.get(agent, "alice").createSession()).rejects.toThrow("No workspace for alice");
  });
});
