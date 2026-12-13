// Each test expects what the core docs' "Images" says of an image store.

import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";

import { IMAGE_REF_PATTERN } from "@chia1104/motoko-wire";

import {
  holdsImageRefs,
  IMAGE_UNAVAILABLE,
  imageContentOf,
  imageKey,
  imageOwnerPrefix,
  imageReader,
  imageScopePrefix,
  ImageStoreError,
  memoryImageStore,
  ownsImage,
  resolveImages,
  runtimeImages,
  storedImageOf,
  storeImages,
} from "../src/index.ts";
import type { ImageStore } from "../src/index.ts";
import { registerImageStoreConformance } from "../src/testing.ts";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const scope = { kind: "desk", name: "alice" };

registerImageStoreConformance({ describe, it }, "memoryImageStore", async (use) => use(memoryImageStore()));

function counting(store: ImageStore, failPuts = 0) {
  const calls = { puts: 0, gets: 0 };
  let failing = failPuts;
  const counted: ImageStore = {
    async put(key, bytes, mimeType) {
      calls.puts += 1;
      if (failing > 0) {
        failing -= 1;
        throw new Error("store down");
      }
      return store.put(key, bytes, mimeType);
    },
    async get(key) {
      calls.gets += 1;
      return store.get(key);
    },
    deletePrefix: (prefix) => store.deletePrefix(prefix),
  };
  return { store: counted, calls };
}

describe("an image store's keys", () => {
  it("are hex under motoko/, the scope's, then the owner's, then the image's", async () => {
    const store = memoryImageStore();
    const { images, keys } = await storeImages(runtimeImages({ store }), scope, "session-1", [
      { mimeType: "image/png", data: PIXEL },
    ]);
    const [image] = images;
    expect(image?.mimeType).toBe("image/png");
    expect(image?.ref).toMatch(IMAGE_REF_PATTERN);
    expect(keys).toEqual([await imageKey(scope, image!.ref)]);
    expect(keys[0]!.startsWith(await imageOwnerPrefix(scope, "session-1"))).toBe(true);
    expect(keys[0]!.startsWith(await imageScopePrefix(scope))).toBe(true);
    expect(await ownsImage("session-1", image!.ref)).toBe(true);
    expect(await ownsImage("session-2", image!.ref)).toBe(false);
  });

  it("name the same bytes the same way for one owner, and apart for another owner or scope", async () => {
    const store = memoryImageStore();
    const image = { mimeType: "image/png" as const, data: PIXEL };
    const first = await storeImages(runtimeImages({ store }), scope, "session-1", [image, image]);
    const again = await storeImages(runtimeImages({ store }), scope, "session-1", [image]);
    const other = await storeImages(runtimeImages({ store }), scope, "session-2", [image]);
    const elsewhere = await storeImages(runtimeImages({ store }), { kind: "desk", name: "bob" }, "session-1", [image]);
    expect(first.keys[0]).toBe(first.keys[1]);
    expect(again.keys[0]).toBe(first.keys[0]);
    expect(other.keys[0]).not.toBe(first.keys[0]);
    expect(elsewhere.keys[0]).not.toBe(first.keys[0]);
    expect(elsewhere.images[0]!.ref).toBe(first.images[0]!.ref);
  });
});

describe("storing images", () => {
  it("tries a failed put again, and keeps the bytes", async () => {
    const { store, calls } = counting(memoryImageStore(), 2);
    const { keys } = await storeImages(runtimeImages({ store }), scope, "s", [{ mimeType: "image/png", data: PIXEL }]);
    expect(calls.puts).toBe(3);
    expect(await store.get(keys[0]!)).toEqual(Uint8Array.from(atob(PIXEL), (char) => char.charCodeAt(0)));
  });

  it("rejects with ImageStoreError once its tries run out", async () => {
    const { store, calls } = counting(memoryImageStore(), 99);
    await expect(
      storeImages(runtimeImages({ store }), scope, "s", [{ mimeType: "image/png", data: PIXEL }]),
    ).rejects.toBeInstanceOf(ImageStoreError);
    expect(calls.puts).toBe(4);
  });

  it("rejects only once every other put has ended, so none lands after it", async () => {
    const memory = memoryImageStore();
    const other = { mimeType: "image/png" as const, data: btoa("other") };
    let slowDone = false;
    const store: ImageStore = {
      ...memory,
      async put(key, bytes, mimeType) {
        if (bytes.length !== 5) throw new Error("store down");
        await new Promise((resolve) => setTimeout(resolve, 30));
        await memory.put(key, bytes, mimeType);
        slowDone = true;
      },
    };
    const images = runtimeImages({ store, retry: { tries: 1 } });
    await expect(
      storeImages(images, scope, "s", [{ mimeType: "image/png", data: PIXEL }, other]),
    ).rejects.toBeInstanceOf(ImageStoreError);
    expect(slowDone).toBe(true);
  });
});

describe("a runtime's images option", () => {
  const image = { mimeType: "image/png" as const, data: PIXEL };

  it("tries a put as often as retry.tries says, and waits as long as its backoff says", async () => {
    const { store, calls } = counting(memoryImageStore(), 99);
    const started = Date.now();
    const images = runtimeImages({ store, retry: { tries: 2, firstMs: 1 } });
    await expect(storeImages(images, scope, "s", [image])).rejects.toBeInstanceOf(ImageStoreError);
    expect(calls.puts).toBe(2);
    expect(Date.now() - started).toBeLessThan(150);
  });

  it("takes the default of each field left out", () => {
    const { retry } = runtimeImages({ store: memoryImageStore(), retry: { firstMs: 5_000 } });
    expect(retry).toEqual({ tries: 4, firstMs: 5_000, maxMs: 5_000 });
    expect(runtimeImages({ store: memoryImageStore() }).retry).toEqual({ tries: 4, firstMs: 200, maxMs: 2_000 });
  });

  it("keeps nothing in memory with cacheBytes 0, and reads the store each time", async () => {
    const { store, calls } = counting(memoryImageStore());
    const images = runtimeImages({ store, cacheBytes: 0 });
    const { images: refs } = await storeImages(images, scope, "s", [image]);
    await images.reader.read(scope, refs[0]!.ref);
    await images.reader.read(scope, refs[0]!.ref);
    expect(calls.gets).toBe(2);
  });

  it("refuses a value out of range, naming it", () => {
    const store = memoryImageStore();
    expect(() => runtimeImages({ store, cacheBytes: -1 })).toThrow(/`images.cacheBytes`/);
    expect(() => runtimeImages({ store, retry: { tries: 0 } })).toThrow(/`images.retry.tries`/);
    expect(() => runtimeImages({ store, retry: { firstMs: Number.NaN } })).toThrow(/`images.retry.firstMs`/);
    expect(() => runtimeImages({ store, retry: { firstMs: 0 } })).toThrow(/`images.retry.firstMs`/);
    expect(() => runtimeImages({ store, retry: { firstMs: 500, maxMs: 100 } })).toThrow(/`images.retry.maxMs`/);
    expect(() => runtimeImages({ store: undefined as unknown as ImageStore })).toThrow(/`images.store`/);
  });
});

describe("reading images for a model request", () => {
  it("gives a model message's references their base64, and reads each key once while it is kept", async () => {
    const { store, calls } = counting(memoryImageStore());
    const { images } = await storeImages(runtimeImages({ store }), scope, "s", [
      { mimeType: "image/png", data: PIXEL },
    ]);
    const reader = imageReader(store);
    const messages: Message[] = [
      { role: "user", content: [imageContentOf(images[0]!), { type: "text", text: "look" }], timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "c",
        toolName: "snap",
        content: [{ type: "text", text: "snapped" }, imageContentOf(images[0]!)],
        isError: false,
        timestamp: 2,
      },
    ];
    expect(holdsImageRefs(messages)).toBe(true);
    const first = await resolveImages(messages, (ref) => reader.read(scope, ref));
    await resolveImages(messages, (ref) => reader.read(scope, ref));
    expect(first.missing).toEqual([]);
    expect(holdsImageRefs(first.messages)).toBe(false);
    expect(first.messages[0]).toMatchObject({
      content: [
        { type: "image", mimeType: "image/png", data: PIXEL },
        { type: "text", text: "look" },
      ],
    });
    expect(first.messages[1]).toMatchObject({ content: [{ type: "text" }, { type: "image", data: PIXEL }] });
    expect(calls.gets).toBe(1);
  });

  it("shares one get among reads of one image under way at once, and counts it once against cacheBytes", async () => {
    const { store, calls } = counting(memoryImageStore());
    const { images } = await storeImages(runtimeImages({ store }), scope, "s", [
      { mimeType: "image/png", data: PIXEL },
    ]);
    const reader = imageReader(store, PIXEL.length);
    const ref = images[0]!.ref;
    expect(await Promise.all([reader.read(scope, ref), reader.read(scope, ref)])).toEqual([PIXEL, PIXEL]);
    await reader.read(scope, ref);
    await reader.read(scope, ref);
    expect(calls.gets).toBe(1);
  });

  it("reads text in place of an image the store no longer holds, and names it", async () => {
    const store = memoryImageStore();
    const { images } = await storeImages(runtimeImages({ store }), scope, "s", [
      { mimeType: "image/png", data: PIXEL },
    ]);
    await store.deletePrefix(await imageScopePrefix(scope));
    const messages: Message[] = [{ role: "user", content: [imageContentOf(images[0]!)], timestamp: 1 }];
    const reader = imageReader(store);
    const { messages: resolved, missing } = await resolveImages(messages, (ref) => reader.read(scope, ref));
    expect(resolved[0]).toMatchObject({ content: [{ type: "text", text: IMAGE_UNAVAILABLE }] });
    expect(missing).toEqual([images[0]!.ref]);
  });

  it("leaves base64 images as they are, and shows each kind as the events do", () => {
    const inline = { mimeType: "image/png" as const, data: PIXEL };
    const ref = { mimeType: "image/webp" as const, ref: `${"a".repeat(64)}/${"b".repeat(64)}` };
    expect(holdsImageRefs([{ role: "user", content: [imageContentOf(inline)], timestamp: 1 }])).toBe(false);
    expect(storedImageOf(imageContentOf(inline))).toEqual(inline);
    expect(storedImageOf(imageContentOf(ref))).toEqual(ref);
  });
});
