// Each test expects what the core docs' "Images" and the durable docs' "The runtime" say of an image store.

import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";

import {
  defineAgent,
  IMAGE_REF_DATA,
  IMAGE_UNAVAILABLE,
  IMAGE_UNREADABLE,
  imageOwnerPrefix,
  ImageStoreError,
  InstanceClosedError,
  SessionNotFoundError,
} from "@chia1104/motoko-core";
import type { ImageStore } from "@chia1104/motoko-core";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { DurableReport, DurableRuntime, LiveChannel, SessionStore } from "../src/index.ts";

import { drivenRuntime, pollUntil } from "./helpers.ts";

const PIXEL = {
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
} as const;

function recordingStore() {
  const objects = new Map<string, Uint8Array>();
  const failing = { gets: 0 };
  const store: ImageStore = {
    async put(key, bytes) {
      objects.set(key, bytes);
    },
    async get(key) {
      if (failing.gets > 0) {
        failing.gets -= 1;
        throw new Error("The image store is down");
      }
      return objects.get(key);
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
  readonly maxRunMs?: number;
}

function start(
  images: ImageStore | undefined,
  { reports = [], sessions, read = [], maxRunMs }: Started = {},
): DurableRuntime {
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
    ...(maxRunMs !== undefined && { maxRunMs: () => maxRunMs }),
    onReport: (report) => reports.push(report),
  });
}

/** An image store whose puts land and whose gets never settle, and whether one was asked. */
function hangingStore() {
  const { store } = recordingStore();
  const asked = { get: false };
  // Never resolved.
  const { promise: never } = Promise.withResolvers<undefined>();
  const hanging: ImageStore = {
    put: (key, bytes, mimeType) => store.put(key, bytes, mimeType),
    get: () => {
      asked.get = true;
      return never;
    },
  };
  return { store: hanging, asked };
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
  it("stay in the image store under the session's prefix when it is deleted, for the app to delete", async () => {
    const { store, objects } = recordingStore();
    const reports: DurableReport[] = [];
    const runtime = start(store, { reports });
    try {
      const instance = runtime.get(agent, "alice");
      const { id } = await instance.createSession();
      await answered(runtime, id, "d");
      await instance.session(id).delete();
      expect(await instance.listSessions()).toEqual([]);
      expect(await keysUnder(objects, id)).toHaveLength(1);
      expect(reports).toEqual([]);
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

  it("are read as text, and reported as image_read_failed with the image, when the store fails after its retries", async () => {
    const { store, failing } = recordingStore();
    const reports: DurableReport[] = [];
    const read: Message[][] = [];
    const runtime = start(store, { reports, read });
    try {
      const { id } = await runtime.get(agent, "alice").createSession();
      failing.gets = Number.POSITIVE_INFINITY;
      await answered(runtime, id, "m");
      const user = read[0]?.find((message) => message.role === "user");
      expect(user?.content).toEqual([
        { type: "text", text: IMAGE_UNREADABLE },
        { type: "text", text: "What is this?" },
      ]);
      expect(reports).toMatchObject([
        { kind: "image_read_failed", sessionId: id, ref: expect.any(String), error: expect.any(ImageStoreError) },
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("stop being read at the run's abort while the store's get hangs, and no model request is sent", async () => {
    const { store, asked } = hangingStore();
    const read: Message[][] = [];
    const runtime = start(store, { read });
    try {
      const instance = runtime.get(agent, "alice");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
      await pollUntil(() => asked.get);
      await session.abort();
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(read).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("send nothing for a run whose abort returned while they were read, however slow the session store", async () => {
    const { store } = recordingStore();
    const memory = memorySessionStore();
    // Each read of the session takes 25 ms, so the watch, which reads it on the abort's notice, learns of the abort only
    // after the images are read.
    const sessions: SessionStore = {
      ...memory,
      read: async (scope, id) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return memory.read(scope, id);
      },
    };
    const asked = { get: false };
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const gated: ImageStore = {
      put: (key, bytes, mimeType) => store.put(key, bytes, mimeType),
      get: async (key) => {
        asked.get = true;
        await gate;
        return store.get(key);
      },
    };
    const read: Message[][] = [];
    const runtime = start(gated, { sessions, read });
    try {
      const instance = runtime.get(agent, "alice");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
      await pollUntil(() => asked.get);
      await session.abort();
      open();
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(read).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("stop being read once the run's time limit passes while the store's get hangs, which ends the run", async () => {
    const { store } = hangingStore();
    const read: Message[][] = [];
    const runtime = start(store, { read, maxRunMs: 100 });
    try {
      const instance = runtime.get(agent, "alice");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", code: "time_limit" });
      expect(read).toEqual([]);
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

/**
 * A runtime the test drives itself, calling `advance` as two workers might, on a live channel that carries no notice,
 * so a work's watch learns of nothing after its first read. Its image store's gets wait for `open`, and its session
 * store's next read fails or hangs as `next` says, and `next.hung` once one hangs.
 */
function driven() {
  const { store: images } = recordingStore();
  const asked = { get: false };
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  const memory = memorySessionStore();
  const next = { read: "works" as "works" | "fails" | "hangs", hung: false };
  // Never resolved.
  const { promise: never } = Promise.withResolvers<undefined>();
  const sessions: SessionStore = {
    ...memory,
    read: async (scope, id) => {
      const now = next.read;
      next.read = "works";
      if (now === "fails") throw new Error("The database is down");
      if (now === "hangs") {
        next.hung = true;
        return never;
      }
      return memory.read(scope, id);
    },
  };
  const silent: LiveChannel = { publish: () => undefined, subscribe: () => () => undefined };
  const read: Message[][] = [];
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 2 }, () => (context: { messages: Message[] }) => {
      read.push(structuredClone(context.messages));
      return fauxAssistantMessage("A dot.");
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = createDurableRuntime({
    agents: [agent],
    store: sessions,
    live: silent,
    models,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    ports: {},
    images: {
      store: {
        put: (key, bytes, mimeType) => images.put(key, bytes, mimeType),
        get: async (key) => {
          asked.get = true;
          await gate;
          return images.get(key);
        },
      },
      retry: { firstMs: 1 },
    },
    waitRecheckMs: 10,
    start: () => undefined,
  });
  return { runtime, asked, open, next, read };
}

describe("a request whose images were read", () => {
  it("is not sent once another worker ended its aborted run while they were read", async () => {
    const { runtime, asked, open, read } = driven();
    try {
      const instance = runtime.get(agent, "alice");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
      const ref = { scope: instance.scope, sessionId: session.id };
      const first = runtime.advance(ref);
      await pollUntil(() => asked.get);
      await session.abort();
      await runtime.advance(ref);
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      open();
      await first;
      expect(read).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("is not sent when the read of its session before it fails, which throws the step to be taken again", async () => {
    const { runtime, asked, open, next, read } = driven();
    try {
      const instance = runtime.get(agent, "alice");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
      const ref = { scope: instance.scope, sessionId: session.id };
      const first = runtime.advance(ref);
      await pollUntil(() => asked.get);
      await session.abort();
      next.read = "fails";
      open();
      await expect(first).rejects.toThrow("The database is down");
      expect(read).toEqual([]);
      await runtime.advance(ref);
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(read).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("stops reading its images, though a read hangs, once another worker ended the aborted run", async () => {
    const { store, asked } = hangingStore();
    const { runtime, deliver } = drivenRuntime(agent, [fauxAssistantMessage("A dot.")], {
      images: { store, retry: { firstMs: 1 } },
    });
    try {
      const instance = runtime.get(agent, "alice");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
      const ref = { scope: instance.scope, sessionId: session.id };
      const first = runtime.advance(ref);
      await pollUntil(() => asked.get);
      await session.abort();
      await runtime.advance(ref);
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      deliver();
      await first;
    } finally {
      await runtime.close();
    }
  });

  it("stops waiting on a read of its session that hangs once the runtime closes", async () => {
    const { runtime, asked, open, next, read } = driven();
    const instance = runtime.get(agent, "alice");
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
    const first = runtime.advance({ scope: instance.scope, sessionId: session.id });
    await pollUntil(() => asked.get);
    next.read = "hangs";
    open();
    await pollUntil(() => next.hung);
    await runtime.close();
    await expect(first).rejects.toBeInstanceOf(InstanceClosedError);
    expect(read).toEqual([]);
  });
});
