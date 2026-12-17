import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent, ImageStoreError, nothingSpent } from "@chia1104/motoko-core";
import type { ImageStore, InstanceSnapshot, StorageScope } from "@chia1104/motoko-core";
import { registerSnapshotConformance } from "@chia1104/motoko-core/testing";
import type { RuntimeConformanceProvider } from "@chia1104/motoko-core/testing";
import { createDurableRuntime, memorySessionStore } from "@chia1104/motoko-durable";

import { createPiRuntime } from "../src/index.ts";
import type { MotokoHost } from "../src/index.ts";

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
