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

/**
 * The reads an export of a session of `turns` questions and answers makes of its store: the calls to `entries`, and
 * the fields of the logged entries they return that it reads.
 */
async function exportReads(turns: number): Promise<{ calls: number; fields: number }> {
  const store = memorySessionStore();
  const reads = { calls: 0, fields: 0 };
  const counting: SessionStore = {
    ...store,
    entries: async (scope, id, after) => {
      reads.calls += 1;
      return (await store.entries(scope, id, after)).map(
        (logged) =>
          new Proxy(logged, {
            get(target, key, receiver) {
              reads.fields += 1;
              return Reflect.get(target, key, receiver);
            },
          }),
      );
    },
  };
  const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: turns }, (_, index) => fauxAssistantMessage(`Noted ${index}.`)));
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
    for (let index = 0; index < turns; index += 1) {
      await session.wait((await session.submit({ text: `Note ${index}`, requestId: `m${index}` })).submissionId);
    }
    Object.assign(reads, { calls: 0, fields: 0 });
    const { sessions } = await instance.export();
    // A snapshot lists its submissions in requestId order, so each is found by its requestId.
    const outcomes = Object.fromEntries(
      (sessions[0]?.submissions ?? []).map(({ requestId, outcome }) => [requestId, outcome]),
    );
    expect(outcomes).toEqual(
      Object.fromEntries(
        Array.from({ length: turns }, (_, index) => [`m${index}`, { status: "answered", text: `Noted ${index}.` }]),
      ),
    );
    return reads;
  } finally {
    await runtime.close();
  }
}

describe("export", () => {
  it("reads a session's log once, and each entry of it a few times, however many submissions it admitted", async () => {
    const [few, many] = [await exportReads(10), await exportReads(40)];
    expect([few.calls, many.calls]).toEqual([1, 1]);
    // Four times the turns read about four times the fields; reading the log once for each submission reads sixteen.
    expect(many.fields).toBeLessThan(few.fields * 5);
  });
});
