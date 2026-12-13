// Each test expects what the core docs' "Images" and the durable docs' "The runtime" say of an image store.

import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";

import {
  defineAgent,
  IMAGE_REF_DATA,
  IMAGE_UNAVAILABLE,
  imageOwnerPrefix,
  ImageStoreError,
  SessionNotFoundError,
} from "@chia1104/motoko-core";
import type { ImageStore } from "@chia1104/motoko-core";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { DurableReport, DurableRuntime, SessionStore } from "../src/index.ts";

const PIXEL = {
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
} as const;

function recordingStore() {
  const objects = new Map<string, Uint8Array>();
  const failing = { deletes: 0 };
  const store: ImageStore = {
    async put(key, bytes) {
      objects.set(key, bytes);
    },
    async get(key) {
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

const agent = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [] });

interface Started {
  readonly reports?: DurableReport[];
  readonly sessions?: SessionStore;
  /** Where each model request's messages go. */
  readonly read?: Message[][];
}

function start(images: ImageStore | undefined, { reports = [], sessions, read = [] }: Started = {}): DurableRuntime {
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 4 }, () => (context: { messages: Message[] }) => {
      read.push(structuredClone(context.messages));
      return fauxAssistantMessage("A dot.");
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  return createDurableRuntime({
    agents: [agent],
    store: sessions ?? memorySessionStore(),
    models,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    ports: {},
    ...(images !== undefined && { images: { store: images, retry: { firstMs: 1 } } }),
    onReport: (report) => reports.push(report),
  });
}

async function answered(runtime: DurableRuntime, sessionId: string, requestId: string): Promise<void> {
  const session = runtime.get(agent, "alice").session(sessionId);
  const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId });
  await session.wait(submissionId);
}

const keysUnder = async (objects: Map<string, Uint8Array>, sessionId: string) => {
  const prefix = await imageOwnerPrefix({ kind: agent.kind, name: "alice" }, sessionId);
  return [...objects.keys()].filter((key) => key.startsWith(prefix));
};

describe("a session's images", () => {
  it("go with the session, and the other sessions keep theirs", async () => {
    const { store, objects } = recordingStore();
    const runtime = start(store);
    try {
      const instance = runtime.get(agent, "alice");
      const kept = await instance.createSession();
      const doomed = await instance.createSession();
      await answered(runtime, kept.id, "k");
      await answered(runtime, doomed.id, "d");
      expect(await keysUnder(objects, doomed.id)).toHaveLength(1);
      await instance.session(doomed.id).delete();
      expect(await keysUnder(objects, doomed.id)).toEqual([]);
      expect(await keysUnder(objects, kept.id)).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });

  it("keep the session when the store cannot delete them, so the delete may be made again", async () => {
    const { store, objects, failing } = recordingStore();
    const runtime = start(store);
    try {
      const instance = runtime.get(agent, "alice");
      const { id } = await instance.createSession();
      await answered(runtime, id, "d");
      failing.deletes = 99;
      await expect(instance.session(id).delete()).rejects.toThrow("delete a session's images");
      expect((await instance.listSessions()).map((session) => session.id)).toEqual([id]);
      failing.deletes = 0;
      await instance.session(id).delete();
      expect(await instance.listSessions()).toEqual([]);
      expect(await keysUnder(objects, id)).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("are never put for a submit to a deleted session, which is refused first", async () => {
    const { store, objects } = recordingStore();
    let puts = 0;
    const runtime = start({
      ...store,
      async put(key, bytes, mimeType) {
        puts += 1;
        await store.put(key, bytes, mimeType);
      },
    });
    try {
      const instance = runtime.get(agent, "alice");
      const { id } = await instance.createSession();
      await instance.session(id).delete();
      const submitted = instance.session(id).submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
      await expect(submitted).rejects.toBeInstanceOf(SessionNotFoundError);
      expect(puts).toBe(0);
      expect(objects.size).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("are deleted when their submit failed partway and its session was deleted meanwhile", async () => {
    const { store, objects } = recordingStore();
    const other = { mimeType: "image/png", data: btoa("other") } as const;
    let sessionId = "";
    let deleting: Promise<void> | undefined;
    // The first put deletes the session; then the put of `other`, 5 bytes, fails, and the pixel's lands.
    const runtime: DurableRuntime = start({
      ...store,
      async put(key, bytes, mimeType) {
        deleting ??= runtime.get(agent, "alice").session(sessionId).delete();
        await deleting;
        if (bytes.length === 5) throw new Error("The image store is down");
        await store.put(key, bytes, mimeType);
      },
    });
    try {
      sessionId = (await runtime.get(agent, "alice").createSession()).id;
      const session = runtime.get(agent, "alice").session(sessionId);
      const submitted = session.submit({ text: "What are these?", images: [PIXEL, other], requestId: "m" });
      await expect(submitted).rejects.toBeInstanceOf(ImageStoreError);
      expect(objects.size).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("report an image the store no longer holds as image_missing", async () => {
    const { store, objects } = recordingStore();
    const reports: DurableReport[] = [];
    const runtime = start(
      {
        put: async (key, bytes, mimeType) => {
          await store.put(key, bytes, mimeType);
          objects.clear();
        },
        get: (key) => store.get(key),
        deletePrefix: (prefix) => store.deletePrefix(prefix),
      },
      { reports },
    );
    try {
      const { id } = await runtime.get(agent, "alice").createSession();
      await answered(runtime, id, "m");
      expect(reports).toMatchObject([{ kind: "image_missing", sessionId: id, ref: expect.any(String) }]);
    } finally {
      await runtime.close();
    }
  });

  it("are read as text, and reported as image_missing, by a runtime started without the image store", async () => {
    const { store } = recordingStore();
    const sessions = memorySessionStore();
    const first = start(store, { sessions });
    const { id } = await first.get(agent, "alice").createSession();
    await answered(first, id, "m1");
    await first.close();
    const reports: DurableReport[] = [];
    const read: Message[][] = [];
    const second = start(undefined, { reports, sessions, read });
    try {
      const session = second.get(agent, "alice").session(id);
      const { submissionId } = await session.submit({ text: "And now?", requestId: "m2" });
      await session.wait(submissionId);
      const user = read[0]?.find((message) => message.role === "user");
      expect(user?.content).toEqual([
        { type: "text", text: IMAGE_UNAVAILABLE },
        { type: "text", text: "What is this?" },
      ]);
      expect(JSON.stringify(read)).not.toContain(IMAGE_REF_DATA);
      expect(reports).toMatchObject([{ kind: "image_missing", sessionId: id, ref: expect.any(String) }]);
    } finally {
      await second.close();
    }
  });
});
