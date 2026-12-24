import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool as definePiDurableTool } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool, ImageStoreError, nothingSpent } from "@chia1104/motoko-core";
import type { ImageStore, InstanceSnapshot, StorageScope } from "@chia1104/motoko-core";
import { registerSnapshotConformance } from "@chia1104/motoko-core/testing";
import type { RuntimeConformanceProvider } from "@chia1104/motoko-core/testing";
import { createDurableRuntime, memorySessionStore } from "@chia1104/motoko-durable";

import { createPiRuntime, defineContext } from "../src/index.ts";
import type { AppExtension, MotokoHost } from "../src/index.ts";

import { durableMemoryHost, fauxModels, isRunEnd, memoryPlace, readUntil } from "./helpers.ts";

const pi: RuntimeConformanceProvider = async (use) => {
  const place = memoryPlace();
  await use((setup) => createPiRuntime({ ...setup, host: durableMemoryHost(place), ports: {} }));
};

// A snapshot goes from either runtime to either, so pi's tests hold the pairs with motoko-durable too.
const durable: RuntimeConformanceProvider = async (use) => {
  const store = memorySessionStore();
  await use((setup) => createDurableRuntime({ ...setup, store, ports: {} }));
};

registerSnapshotConformance({ describe, it }, "a snapshot of the pi runtime, into the pi runtime", pi, pi);
registerSnapshotConformance({ describe, it }, "a snapshot of the pi runtime, into the durable runtime", pi, durable);
registerSnapshotConformance({ describe, it }, "a snapshot of the durable runtime, into the pi runtime", durable, pi);

describe("an import into the pi runtime", () => {
  const agent = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [] });
  const scope = { kind: agent.kind, name: "alice" };
  const PIXEL = {
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  } as const;

  it("gives the calls of the session it makes requestIds of their own, though its id is the first session's", async () => {
    const requestIds: string[] = [];
    const save = defineTool({
      name: "save",
      description: "Save a note",
      tier: "write",
      parameters: z.object({}),
      async execute(_args, { requestId }) {
        requestIds.push(requestId);
        return { text: "Saved." };
      },
    });
    const keeper = defineAgent({ kind: "keeper", instructions: "You keep notes.", tools: [save] });
    const { faux, models, model } = fauxModels();
    const runs: { id: string; snapshot: InstanceSnapshot }[] = [];
    for (const requestId of ["m1", "m2"]) {
      const runtime = createPiRuntime({
        agents: [keeper],
        host: durableMemoryHost(),
        models,
        ports: {},
        defaultModel: model,
      });
      const instance = runtime.get(keeper, "alice");
      const moved = runs[0]?.snapshot;
      const id =
        moved === undefined
          ? (await instance.createSession()).id
          : Object.values((await instance.import(moved)).sessionIds)[0]!;
      const session = instance.session(id);
      // Some providers give the calls of every turn the same ids.
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("save", {}, { id: "call-0" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Saved."),
      ]);
      await session.wait((await session.submit({ text: "Save it", requestId })).submissionId);
      runs.push({ id, snapshot: await instance.export() });
      await runtime.close();
    }
    expect(runs[1]!.id).toBe(runs[0]!.id);
    // The number a call ends with is its task's, which either store counts for itself, so the rest tells them apart.
    const [before, after] = requestIds.map((each) => each.slice(0, each.lastIndexOf(":")));
    expect(before).toContain("call-0");
    expect(after).toContain("call-0");
    expect(after).not.toBe(before);
  });

  it("leaves the conversations of an import that failed for the host to erase, and none of one that landed", async () => {
    const { models, model } = fauxModels();
    const snapshot: InstanceSnapshot = {
      format: "motoko.instance",
      version: 1,
      scope,
      exportedAt: 1,
      sessions: [
        {
          id: "s-1",
          createdAt: 1,
          updatedAt: 2,
          settings: { model },
          history: [
            { type: "user", text: "What is this?", images: [PIXEL], at: 1 },
            { type: "assistant", message: fauxAssistantMessage("A dot.") },
            { type: "end", reason: "done", at: 2 },
          ],
          submissions: [],
          ownUsage: nothingSpent(),
        },
      ],
    };
    const erased: number[] = [];
    const host: MotokoHost = {
      ...durableMemoryHost(),
      async erase(_scope: StorageScope, _lease, conversations) {
        erased.push(...conversations.map(Number));
      },
    };
    const failing = { puts: true };
    const images: ImageStore = {
      async put() {
        if (failing.puts) throw new Error("The image store is down");
      },
      async get() {
        return undefined;
      },
    };
    const runtime = createPiRuntime({
      agents: [agent],
      host,
      models,
      ports: {},
      defaultModel: model,
      images: { store: images, retry: { tries: 1 } },
    });
    try {
      await expect(runtime.get(agent, scope.name).import(snapshot)).rejects.toBeInstanceOf(ImageStoreError);
      await runtime.get(agent, scope.name).close();
      expect(erased).toHaveLength(1);
      const left = erased[0];

      failing.puts = false;
      const { sessionIds } = await runtime.get(agent, scope.name).import(snapshot);
      await runtime.get(agent, scope.name).close();
      // This host keeps what it is asked to erase, so it is asked again at every close.
      expect(new Set(erased)).toEqual(new Set([left]));
      const instance = runtime.get(agent, scope.name);
      expect((await instance.listSessions()).map(({ id }) => id)).toEqual([sessionIds["s-1"]]);
      const items = await readUntil(instance.session(sessionIds["s-1"]!), isRunEnd);
      expect(items.map(({ event }) => event.type)).toContain("assistant:end");
    } finally {
      await runtime.close();
    }
  });
});

describe("a snapshot of what a pi instance's app extensions put before the model", () => {
  const desk = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [] });
  const PIXEL = {
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  } as const;
  // A tool of pi-durable's own returns any content, such as an image between two texts.
  const shot = definePiDurableTool({
    name: "shot",
    description: "Take a screenshot",
    parameters: { type: "object", properties: {} },
    async execute() {
      return {
        output: [
          { type: "text", text: "Before." },
          { type: "image", ...PIXEL },
          { type: "text", text: "After." },
        ],
      };
    },
  });
  const extensions: readonly AppExtension[] = [
    defineContext({ name: "memory", input: ({ text }) => (text === "Remember this" ? "The project is 123." : "") }),
    { extension: defineExtension({ name: "camera", tools: [shot] }), tier: () => "read" },
  ];
  const answer = (text: string) => fauxAssistantMessage(text);
  const call = (name: string, id: string) =>
    fauxAssistantMessage(fauxToolCall(name, {}, { id }), { stopReason: "toolUse" });
  /** What a provider sends of a request but its system prompt, without any message's time or a runtime's own fields. */
  const read = (messages: readonly Message[]) =>
    messages.flatMap((message): object[] => {
      if (message.role === "system") return [];
      if (message.role !== "toolResult") return [{ ...message, timestamp: 0 }];
      const { toolCallId, toolName, content, isError } = message;
      return [{ role: message.role, toolCallId, toolName, content, isError }];
    });

  it.each(["pi", "durable"] as const)(
    "carries an input's context and a result's content in order into the %s runtime, which the model reads as before",
    async (into) => {
      const { faux, models, model } = fauxModels();
      const requests: (readonly Message[])[] = [];
      const script = (steps: readonly FauxResponseStep[]) =>
        faux.setResponses(
          steps.map((step) => (request, options, state, at) => {
            requests.push(request.messages);
            return typeof step === "function" ? step(request, options, state, at) : step;
          }),
        );
      const setup = { agents: [desk], models, ports: {}, defaultModel: model };
      const source = createPiRuntime({
        ...setup,
        host: durableMemoryHost(memoryPlace()),
        extensionsFor: () => extensions,
      });
      const target =
        into === "pi"
          ? createPiRuntime({ ...setup, host: durableMemoryHost(memoryPlace()) })
          : createDurableRuntime({ ...setup, store: memorySessionStore() });
      try {
        script([answer("Noted."), call("shot", "call-1"), answer("A dot between two texts.")]);
        const instance = source.get(desk, "alice");
        const { id } = await instance.createSession();
        const session = instance.session(id);
        await session.wait((await session.submit({ text: "Remember this", requestId: "m1" })).submissionId);
        await session.wait((await session.submit({ text: "Take a shot", requestId: "m2" })).submissionId);
        const snapshot = await instance.export();
        const [{ history }] = snapshot.sessions as [InstanceSnapshot["sessions"][number]];
        expect(history.find((entry) => entry.type === "user")).toMatchObject({
          text: "Remember this",
          context: [expect.stringContaining("The project is 123.")],
        });
        expect(history.find((entry) => entry.type === "result")).toMatchObject({
          content: [
            { type: "text", text: "Before." },
            { type: "image", ...PIXEL },
            { type: "text", text: "After." },
          ],
        });

        const home = target.get(desk, "bob");
        const { sessionIds } = await home.import(snapshot);
        expect((await home.export()).sessions.map((each) => each.history)).toEqual([history]);
        script([answer("Nothing."), answer("Nothing.")]);
        for (const each of [session, home.session(sessionIds[id]!)]) {
          await each.wait((await each.submit({ text: "Anything else?", requestId: "m3" })).submissionId);
        }
        expect(read(requests.at(-1)!)).toEqual(read(requests.at(-2)!));
      } finally {
        await source.close();
        await target.close();
      }
    },
  );
});
