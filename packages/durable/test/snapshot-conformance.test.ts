import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";
import { registerSnapshotConformance } from "@chia1104/motoko-core/testing";
import type { RuntimeConformanceProvider } from "@chia1104/motoko-core/testing";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { SessionStore } from "../src/index.ts";

const inMemory: RuntimeConformanceProvider = async (use) => {
  const store = memorySessionStore();
  await use((setup) => createDurableRuntime({ ...setup, store, ports: {} }));
};

registerSnapshotConformance(
  { describe, it },
  "a snapshot of the durable runtime, into the durable runtime",
  inMemory,
  inMemory,
);

describe("export", () => {
  it("reads a session's log once, however many submissions it admitted", async () => {
    const store = memorySessionStore();
    let reads = 0;
    const counting: SessionStore = {
      ...store,
      entries: (scope, id, after) => {
        reads += 1;
        return store.entries(scope, id, after);
      },
    };
    const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
    const faux = fauxProvider();
    faux.setResponses(Array.from({ length: 20 }, (_, index) => fauxAssistantMessage(`Noted ${index}.`)));
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = createDurableRuntime({
      agents: [agent],
      store: counting,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      for (let index = 0; index < 20; index += 1) {
        await session.wait((await session.submit({ text: `Note ${index}`, requestId: `m${index}` })).submissionId);
      }
      reads = 0;
      const { sessions } = await instance.export();
      expect(sessions[0]?.submissions.map(({ outcome }) => outcome)).toEqual(
        Array.from({ length: 20 }, (_, index) => ({ status: "answered", text: `Noted ${index}.` })),
      );
      expect(reads).toBe(1);
    } finally {
      await runtime.close();
    }
  });
});
