// Each test expects what the core docs' "Images" and the pi docs' "The runtime" say of an image store.

import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { defineAgent, IMAGE_REF_DATA, IMAGE_UNAVAILABLE, imageOwnerPrefix } from "@chia1104/motoko-core";
import type { ImageStore, StorageScope } from "@chia1104/motoko-core";

import { createPiRuntime } from "../src/index.ts";
import type { InstanceReport, MotokoHost, PiRuntime } from "../src/index.ts";

import { durableMemoryHost, eventually, fauxModels, isRunEnd, memoryPlace, readUntil } from "./helpers.ts";

const PIXEL = {
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
} as const;
const agent = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [] });
const scope = { kind: agent.kind, name: "alice" };

function recordingStore() {
  const objects = new Map<string, Uint8Array>();
  const failing = { deletes: 0, gets: 0, keep: true };
  const store: ImageStore = {
    async put(key, bytes) {
      if (failing.keep) objects.set(key, bytes);
    },
    async get(key) {
      if (failing.gets > 0) {
        failing.gets -= 1;
        throw new Error("The image store is down");
      }
      return objects.get(key);
    },
    async deletePrefix(prefix) {
      if (failing.deletes > 0) {
        failing.deletes -= 1;
        throw new Error("The image store is down");
      }
      for (const key of [...objects.keys()]) if (key.startsWith(prefix)) objects.delete(key);
    },
  };
  return { store, objects, failing };
}

/** A host that erases every conversation it is asked to, as a store does once nothing holds them. */
function erasingHost(): MotokoHost {
  return {
    ...durableMemoryHost(),
    async erase(_scope: StorageScope, _lease, conversations) {
      return [...conversations];
    },
  };
}

let runtime: PiRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

function start(
  images: ImageStore | undefined,
  reports: InstanceReport[] = [],
  host: MotokoHost = erasingHost(),
  read: Message[][] = [],
) {
  const models = fauxModels();
  models.faux.setResponses(
    Array.from({ length: 4 }, () => (context: { messages: Message[] }) => {
      read.push(structuredClone(context.messages));
      return fauxAssistantMessage("A dot.");
    }),
  );
  runtime = createPiRuntime({
    agents: [agent],
    host,
    models: models.models,
    ports: {},
    defaultModel: models.model,
    ...(images !== undefined && { images: { store: images, retry: { firstMs: 1 }, readRetry: { firstMs: 1 } } }),
    onReport: (report) => reports.push(report),
  });
  return runtime.get(agent, scope.name);
}

async function answered(instance: ReturnType<typeof start>, sessionId: string, requestId: string) {
  const session = instance.session(sessionId);
  await session.submit({ text: "What is this?", images: [PIXEL], requestId });
  await readUntil(session, isRunEnd);
}

const keysUnder = async (objects: Map<string, Uint8Array>, sessionId: string) => {
  const prefix = await imageOwnerPrefix(scope, sessionId);
  return [...objects.keys()].filter((key) => key.startsWith(prefix));
};

describe("a session's images", () => {
  it("go once the host erased the session, as the instance closes, and the other sessions keep theirs", async () => {
    const { store, objects } = recordingStore();
    const instance = start(store);
    const kept = await instance.createSession();
    const doomed = await instance.createSession();
    await answered(instance, kept.id, "k");
    await answered(instance, doomed.id, "d");
    await instance.session(doomed.id).delete();
    expect(await keysUnder(objects, doomed.id)).toHaveLength(1);
    await instance.close();
    expect(await keysUnder(objects, doomed.id)).toEqual([]);
    expect(await keysUnder(objects, kept.id)).toHaveLength(1);
  });

  it("stay when the store cannot delete them, which is reported as image_delete_failed", async () => {
    const { store, objects, failing } = recordingStore();
    const reports: InstanceReport[] = [];
    const instance = start(store, reports);
    const { id } = await instance.createSession();
    await answered(instance, id, "d");
    await instance.session(id).delete();
    failing.deletes = 99;
    await instance.close();
    expect(reports).toMatchObject([{ source: "runtime", kind: "image_delete_failed" }]);
    expect(await keysUnder(objects, id)).toHaveLength(1);
  });

  it("are read again after a failed read, reported as image_read_failed, and one gone as image_missing", async () => {
    const { store, failing } = recordingStore();
    const reports: InstanceReport[] = [];
    const instance = start(store, reports, durableMemoryHost());
    const first = await instance.createSession();
    failing.gets = 1;
    await answered(instance, first.id, "1");
    failing.keep = false;
    const second = await instance.createSession();
    await answered(instance, second.id, "2");
    expect(reports).toMatchObject([
      { source: "runtime", kind: "image_read_failed", sessionId: first.id },
      { source: "runtime", kind: "image_missing", sessionId: second.id, ref: expect.any(String) },
    ]);
  });

  it("are read as text, and reported as image_missing, by a runtime started without the image store", async () => {
    const { store } = recordingStore();
    const place = memoryPlace();
    const first = start(store, [], durableMemoryHost(place));
    const { id } = await first.createSession();
    await answered(first, id, "m1");
    await runtime!.close();
    const reports: InstanceReport[] = [];
    const read: Message[][] = [];
    const session = start(undefined, reports, durableMemoryHost(place), read).session(id);
    await session.submit({ text: "And now?", requestId: "m2" });
    await eventually(() => read.length === 1);
    const user = read[0]?.find((message) => message.role === "user");
    expect(user?.content).toEqual([
      { type: "text", text: IMAGE_UNAVAILABLE },
      { type: "text", text: "What is this?" },
    ]);
    expect(JSON.stringify(read)).not.toContain(IMAGE_REF_DATA);
    expect(reports).toMatchObject([
      { source: "runtime", kind: "image_missing", sessionId: id, ref: expect.any(String) },
    ]);
  });
});
