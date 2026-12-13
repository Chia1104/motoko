import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

import type { Image, ImageRef, StoredImage } from "@chia1104/motoko-wire";

import { backoffMs, backoffOption, countOption } from "./async.ts";
import type { Backoff } from "./async.ts";
import { MotokoRuntimeError } from "./errors.ts";
import { scopeKey } from "./scope.ts";
import type { StorageScope } from "./scope.ts";

/**
 * Where a runtime keeps images' bytes in place of its session store, such as S3, R2, GCS or Vercel Blob. The runtime
 * makes every key (`imageKey`), from SHA-256 hashes alone, so a key holds only lowercase hex, `/` and the `motoko/`
 * prefix, and one key always names the same bytes.
 */
export interface ImageStore {
  /** Keeps `bytes` under `key`. Putting a key again puts the same bytes, so a retry is harmless. */
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  /** The bytes under `key`, or `undefined` when the store holds none. A failure to read rejects. */
  get(key: string): Promise<Uint8Array | undefined>;
  /** Deletes every object whose key starts with `prefix`: a scope's (`imageScopePrefix`), a log's, or one image's key. */
  deletePrefix(prefix: string): Promise<void>;
}

/** An image store in this process's memory, for tests and for a process that keeps nothing across a restart. */
export function memoryImageStore(): ImageStore {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, bytes) {
      objects.set(key, bytes.slice());
    },
    async get(key) {
      return objects.get(key)?.slice();
    },
    async deletePrefix(prefix) {
      for (const key of [...objects.keys()]) if (key.startsWith(prefix)) objects.delete(key);
    },
  };
}

/** The image store failed to keep a call's images, after its retries. Nothing of the call was admitted. */
export class ImageStoreError extends MotokoRuntimeError {
  override readonly name = "ImageStoreError";
}

async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  // SAFETY: the digest reads the bytes only; a view over a shared buffer reads the same.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The prefix of every key of `scope`'s images. Deleting it deletes them all, as deleting the scope must. */
export async function imageScopePrefix(scope: StorageScope): Promise<string> {
  return `motoko/${await sha256(scopeKey(scope))}/`;
}

/** The prefix of the keys of the images `owner` stored first: a session, or a pi-durable conversation. */
export async function imageOwnerPrefix(scope: StorageScope, owner: string): Promise<string> {
  return `${await imageScopePrefix(scope)}${await sha256(owner)}/`;
}

/** The key of `scope`'s image `ref` in the image store. An app that serves images itself signs URLs for this key. */
export async function imageKey(scope: StorageScope, ref: string): Promise<string> {
  return `${await imageScopePrefix(scope)}${ref}`;
}

/** Whether `owner` stored image `ref` first. */
export async function ownsImage(owner: string, ref: string): Promise<boolean> {
  return ref.startsWith(`${await sha256(owner)}/`);
}

/** How a model message spells an image the image store keeps: this prefix, then its reference. */
export const IMAGE_REF_DATA = "motoko-image:";

/** What the model reads in place of an image the image store no longer holds. */
export const IMAGE_UNAVAILABLE = "[An image was here, but the image store no longer holds it.]";

/** The reference a model message's image `data` spells, or `undefined` for base64 data. */
export const refOfData = (data: string): string | undefined =>
  data.startsWith(IMAGE_REF_DATA) ? data.slice(IMAGE_REF_DATA.length) : undefined;

/** A stored image as a model message's content: its bytes, or its reference, which `resolveImages` reads. */
export const imageContentOf = (image: StoredImage): ImageContent =>
  "ref" in image
    ? { type: "image", mimeType: image.mimeType, data: `${IMAGE_REF_DATA}${image.ref}` }
    : { type: "image", mimeType: image.mimeType, data: image.data };

/** A model message's image as a session's events show it. */
export function storedImageOf({ mimeType, data }: ImageContent): StoredImage {
  // SAFETY: a session's images are of the types `submit` takes, which are the wire's.
  const type = mimeType as Image["mimeType"];
  const ref = refOfData(data);
  return ref === undefined ? { mimeType: type, data } : { mimeType: type, ref };
}

function bytesOf(base64: string): Uint8Array {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at += 1) bytes[at] = text.charCodeAt(at);
  return bytes;
}

function base64Of(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/** How a runtime tries an image store's put or delete again: `tries` in all, waiting as the backoff says. */
export interface ImageRetry extends Backoff {
  readonly tries: number;
}

/** What a runtime's `images.retry` defaults to: 4 tries, 200 ms apart and doubling, up to 2 s. */
export const IMAGE_PUT_RETRY: ImageRetry = { tries: 4, firstMs: 200, maxMs: 2_000 };

/** What a runtime's `images.cacheBytes` defaults to: 64 MiB, at least 14 images of pi-durable's largest. */
export const IMAGE_CACHE_BYTES = 64 * 1024 * 1024;

/** A runtime's `images` option: the app's image store, and how the runtime uses it. */
export interface ImageStoreOptions {
  readonly store: ImageStore;
  /**
   * How much base64 the runtime keeps in memory of the images it read last, in bytes, so a model request reads each
   * kept image without the store. 0 keeps none. Default: `IMAGE_CACHE_BYTES`, 64 MiB.
   */
  readonly cacheBytes?: number;
  /**
   * How a put or a delete that failed is tried again: `tries` in all, waiting `firstMs`, then twice as long each time,
   * up to `maxMs`. Each field left out takes `IMAGE_PUT_RETRY`'s: 4 tries, from 200 ms up to 2 s.
   */
  readonly retry?: Partial<ImageRetry>;
}

/** A runtime's image store as its `images` option sets it up: the store, its retries, and the reader it shares. */
export interface RuntimeImages {
  readonly store: ImageStore;
  readonly retry: ImageRetry;
  readonly reader: ImageReader;
}

/** A runtime's `images` option, each value left out given its default. Throws a TypeError for a value out of range. */
export function runtimeImages(options: ImageStoreOptions): RuntimeImages {
  const { store } = options;
  if (typeof store?.put !== "function" || typeof store.get !== "function" || typeof store.deletePrefix !== "function") {
    throw new TypeError("`images.store` must be an image store, with `put`, `get` and `deletePrefix`");
  }
  const cacheBytes = countOption("images.cacheBytes", options.cacheBytes, IMAGE_CACHE_BYTES, 0);
  const retry = {
    tries: countOption("images.retry.tries", options.retry?.tries, IMAGE_PUT_RETRY.tries, 1),
    ...backoffOption("images.retry", options.retry, IMAGE_PUT_RETRY),
  };
  return { store, retry, reader: imageReader(store, cacheBytes) };
}

/** Runs `action`, tried again as `retry` says; the last failure rejects with `ImageStoreError`. */
async function retried(retry: ImageRetry, action: () => Promise<void>, what: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (attempt + 1 >= retry.tries) {
        throw new ImageStoreError(`The image store failed to ${what}: ${String(error)}`, { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, backoffMs(retry, attempt)));
    }
  }
}

/** Each image's bytes, its reference under `owner`, and its key, in order. */
async function planned(scope: StorageScope, owner: string, images: readonly Image[]) {
  const ownerKey = await sha256(owner);
  const prefix = await imageScopePrefix(scope);
  return Promise.all(
    images.map(async ({ mimeType, data }) => {
      const bytes = bytesOf(data);
      const ref = `${ownerKey}/${await sha256(bytes)}`;
      return { mimeType, bytes, ref, key: `${prefix}${ref}` };
    }),
  );
}

/**
 * Puts each image in the store under the keys of `owner`, the log it goes to first, and gives their references in
 * order. A put that fails is tried again as `images.retry` says; the last failure rejects with `ImageStoreError`, once
 * every other put has ended, so none lands after the call: what they put stays under `owner`'s keys, which deleting
 * its session deletes. A caller that cannot commit the images after all deletes `keys`, or `imageKeysOf` the images
 * after a failure, once their session is gone.
 */
export async function storeImages(
  { store, retry }: RuntimeImages,
  scope: StorageScope,
  owner: string,
  images: readonly Image[],
): Promise<{ readonly images: ImageRef[]; readonly keys: string[] }> {
  const settled = await Promise.allSettled(
    (await planned(scope, owner, images)).map(async ({ mimeType, bytes, ref, key }) => {
      await retried(retry, () => store.put(key, bytes, mimeType), "keep an image");
      return { image: { mimeType, ref }, key };
    }),
  );
  const stored = settled.map((one) => {
    if (one.status === "rejected") throw one.reason;
    return one.value;
  });
  return { images: stored.map((one) => one.image), keys: stored.map((one) => one.key) };
}

/** The keys `storeImages` puts `images` under for `owner`, whether it put them or not. */
export async function imageKeysOf(scope: StorageScope, owner: string, images: readonly Image[]): Promise<string[]> {
  return (await planned(scope, owner, images)).map(({ key }) => key);
}

/**
 * Deletes the images each of `owners` stored first, as deleting their sessions must, each delete tried as
 * `images.retry` says; the last failure rejects with `ImageStoreError`.
 */
export async function deleteImagesOf(
  { store, retry }: RuntimeImages,
  scope: StorageScope,
  owners: readonly string[],
): Promise<void> {
  for (const owner of owners) {
    const prefix = await imageOwnerPrefix(scope, owner);
    await retried(retry, () => store.deletePrefix(prefix), "delete a session's images");
  }
}

/**
 * Deletes the objects `storeImages` put for a call that could not commit them, each once. Rejects with the first
 * failure once every delete has ended, so the caller reports it.
 */
export async function forgetImages(store: ImageStore, keys: readonly string[]): Promise<void> {
  // Every key has the same length, so the prefix that is a whole key is that key alone.
  const settled = await Promise.allSettled(keys.map((key) => store.deletePrefix(key)));
  for (const one of settled) if (one.status === "rejected") throw one.reason;
}

/** Reads images from an image store as base64, keeping the newest in memory. */
export interface ImageReader {
  /** Image `ref` of `scope` as base64, or `undefined` when the store holds none. A failure to read rejects. */
  read(scope: StorageScope, ref: string): Promise<string | undefined>;
}

/**
 * Reads `store`, keeping up to `cacheBytes` of base64 of the images it read last. A key always names the same bytes,
 * so what it keeps never goes stale. Reads of one key under way at once share one `get`.
 */
export function imageReader(store: ImageStore, cacheBytes = IMAGE_CACHE_BYTES): ImageReader {
  const kept = new Map<string, string>();
  const reading = new Map<string, Promise<string | undefined>>();
  let size = 0;
  const keep = (key: string, data: string) => {
    if (data.length > cacheBytes || kept.has(key)) return;
    kept.set(key, data);
    size += data.length;
    for (const [oldest, value] of kept) {
      if (size <= cacheBytes) break;
      kept.delete(oldest);
      size -= value.length;
    }
  };
  return {
    async read(scope, ref) {
      const key = await imageKey(scope, ref);
      const hit = kept.get(key);
      if (hit !== undefined) {
        kept.delete(key);
        kept.set(key, hit);
        return hit;
      }
      const pending = reading.get(key);
      if (pending !== undefined) return pending;
      // `get` starts a tick later, so the read is in `reading` before even a `get` that throws at once ends it.
      const read = Promise.resolve()
        .then(() => store.get(key))
        .then((bytes) => {
          if (bytes === undefined) return undefined;
          const data = base64Of(bytes);
          keep(key, data);
          return data;
        })
        .finally(() => reading.delete(key));
      reading.set(key, read);
      return read;
    },
  };
}

/** Whether a message holds an image by reference, which `resolveImages` reads before a model request. */
export function holdsImageRefs(messages: readonly Message[]): boolean {
  return messages.some(
    (message) =>
      message.role !== "assistant" &&
      typeof message.content !== "string" &&
      message.content.some((part) => part.type === "image" && refOfData(part.data) !== undefined),
  );
}

/**
 * `messages` with each image held by reference read through `read`, for one model request: its base64, or
 * `IMAGE_UNAVAILABLE` as text where `read` finds none, which `missing` lists. A failure of `read` rejects.
 */
export async function resolveImages(
  messages: readonly Message[],
  read: (ref: string) => Promise<string | undefined>,
): Promise<{ readonly messages: Message[]; readonly missing: string[] }> {
  const missing: string[] = [];
  const resolve = async (part: TextContent | ImageContent): Promise<TextContent | ImageContent> => {
    if (part.type !== "image") return part;
    const ref = refOfData(part.data);
    if (ref === undefined) return part;
    const data = await read(ref);
    if (data !== undefined) return { ...part, data };
    missing.push(ref);
    return { type: "text", text: IMAGE_UNAVAILABLE };
  };
  const resolved = await Promise.all(
    messages.map(async (message): Promise<Message> => {
      if (message.role === "assistant" || typeof message.content === "string") return message;
      const content = await Promise.all(message.content.map(resolve));
      return { ...message, content } as Message;
    }),
  );
  return { messages: resolved, missing };
}
