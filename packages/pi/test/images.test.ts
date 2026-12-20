// Each test expects what the core docs' "Images" and the pi docs' "The runtime" say of an image store.

import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  defineAgent,
  IMAGE_REF_DATA,
  IMAGE_UNAVAILABLE,
  IMAGE_UNREADABLE,
  imageOwnerPrefix,
  ImageStoreError,
} from "@chia1104/motoko-core";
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
  const failing = { gets: 0, keep: true };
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
  };
  return { store, objects, failing };
}

/** A host that erases sessions, keeping the conversations it was asked to erase. */
function erasingHost(): { host: MotokoHost; asked: string[] } {
  const asked: string[] = [];
  const host: MotokoHost = {
    ...durableMemoryHost(),
    async erase(_scope: StorageScope, _lease, conversations) {
      asked.push(...conversations.map(String));
    },
  };
  return { host, asked };
}

let runtime: PiRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

function start(
  images: ImageStore | undefined,
  reports: InstanceReport[] = [],
  host: MotokoHost = durableMemoryHost(),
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
    ...(images !== undefined && { images: { store: images, retry: { firstMs: 1 } } }),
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
  it("stay in the image store when the host erased their session, for the app to delete", async () => {
    const { store, objects } = recordingStore();
    const reports: InstanceReport[] = [];
    const { host, asked } = erasingHost();
    const instance = start(store, reports, host);
    const { id } = await instance.createSession();
    await answered(instance, id, "d");
    await instance.session(id).delete();
    expect(asked).toEqual([id]);
    await instance.close();
    expect(await keysUnder(objects, id)).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  it("are read as text, reported as image_read_failed once the store failed after its retries, and image_missing once gone", async () => {
    const { store, failing } = recordingStore();
    const reports: InstanceReport[] = [];
    const read: Message[][] = [];
    const instance = start(store, reports, durableMemoryHost(), read);
    const first = await instance.createSession();
    failing.gets = Number.POSITIVE_INFINITY;
    await answered(instance, first.id, "1");
    failing.gets = 0;
    expect(read[0]?.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: IMAGE_UNREADABLE },
      { type: "text", text: "What is this?" },
    ]);
    failing.keep = false;
    const second = await instance.createSession();
    await answered(instance, second.id, "2");
    expect(reports).toMatchObject([
      {
        source: "runtime",
        kind: "image_read_failed",
        sessionId: first.id,
        ref: expect.any(String),
        error: expect.any(ImageStoreError),
      },
      { source: "runtime", kind: "image_missing", sessionId: second.id, ref: expect.any(String) },
    ]);
  });

  it("stop being read at the run's abort while the store's get hangs, and no model request is sent", async () => {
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
    const read: Message[][] = [];
    const instance = start(hanging, [], durableMemoryHost(), read);
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m" });
    await eventually(() => asked.get);
    await session.abort();
    expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
    expect(read).toEqual([]);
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
