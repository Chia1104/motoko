import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

import type { Image, ImageRef, StoredImage } from "@chia1104/motoko-wire";

import { backoffMs, backoffOption, countOption, untilAborted } from "./async.ts";
import type { Backoff } from "./async.ts";
import { MotokoRuntimeError } from "./errors.ts";
import { scopeKey } from "./scope.ts";
import type { StorageScope } from "./scope.ts";

/**
 * Where a runtime keeps images' bytes in place of its session store, such as S3, R2, GCS or Vercel Blob. The runtime
 * makes every key (`imageKey`), from SHA-256 hashes alone, so a key holds only lowercase hex, `/` and the `motoko/`
 * prefix, and one key always names the same bytes. The runtime only puts and reads objects: how long one is kept, and
 * when it is deleted, is the app's to decide, as for any other object it stores.
 */
export interface ImageStore {
  /** Keeps `bytes` under `key`. Putting a key again puts the same bytes, so a retry is harmless. */
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  /**
   * The bytes under `key`, or `undefined` when the store holds none. A failure to read rejects. It settles in a time
   * the store's client bounds: a `get` that never settles holds every model request that reads its image until the
   * request's run stops, so the client gives each request a timeout.
   */
  get(key: string): Promise<Uint8Array | undefined>;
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
  };
}

/**
 * The image store failed, after its retries: to keep a call's images, of which nothing was admitted, or to read an
 * image.
 */
export class ImageStoreError extends MotokoRuntimeError {
  override readonly name = "ImageStoreError";
}

/** The SHA-256 of `data`, a string's as its UTF-8, in hex. */
export async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  // SAFETY: the digest reads the bytes only; a view over a shared buffer reads the same.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The prefix of every key of `scope`'s images, for an app that deletes them with its scope. */
export async function imageScopePrefix(scope: StorageScope): Promise<string> {
  return `motoko/${await sha256(scopeKey(scope))}/`;
}

/**
 * The prefix of the keys of the images `owner` stored first: a session, or a pi-durable conversation. An app that
 * deletes a session's images deletes those under its prefix.
 */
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

/** What the model reads in place of an image the image store no longer holds, or of any for a runtime without one. */
export const IMAGE_UNAVAILABLE =
  "[An image was here, but it is no longer available. Ask the user to send it again if you need it.]";

/** What the model reads in place of an image the image store failed to give, after its retries. */
export const IMAGE_UNREADABLE = "[An image was here, but it could not be read just now.]";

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

/** How a runtime tries an image store's put or read again: `tries` in all, waiting as the backoff says. */
export interface ImageRetry extends Backoff {
  readonly tries: number;
}

/** What a runtime's `images.retry` defaults to: 4 tries, 200 ms apart and doubling, up to 2 s. */
export const IMAGE_RETRY: ImageRetry = { tries: 4, firstMs: 200, maxMs: 2_000 };

/** What a runtime's `images.cacheBytes` defaults to: 64 MiB, at least 14 images of pi-durable's largest. */
export const IMAGE_CACHE_BYTES = 64 * 1024 * 1024;

/** A runtime's `images` option: the app's image store, and how the runtime uses it. */
export interface ImageStoreOptions {
  readonly store: ImageStore;
  /**
   * How much base64 the runtime keeps in memory of the images it read last, in bytes, so a model request reads each
   * kept image without the store. A kept image is still read after the app deleted its object, until the runtime lets
   * it go or restarts, so an app that must stop serving an image keeps none; a read under way as the object goes may
   * still give it to the reads that share it. 0 keeps none. Default: `IMAGE_CACHE_BYTES`, 64 MiB.
   */
  readonly cacheBytes?: number;
  /**
   * How a put or a read that failed is tried again: `tries` in all, waiting `firstMs`, then twice as long each time,
   * up to `maxMs`. Each field left out takes `IMAGE_RETRY`'s: 4 tries, from 200 ms up to 2 s.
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
  if (typeof store?.put !== "function" || typeof store.get !== "function") {
    throw new TypeError("`images.store` must be an image store, with `put` and `get`");
  }
  const cacheBytes = countOption("images.cacheBytes", options.cacheBytes, IMAGE_CACHE_BYTES, 0);
  const retry = {
    tries: countOption("images.retry.tries", options.retry?.tries, IMAGE_RETRY.tries, 1),
    ...backoffOption("images.retry", options.retry, IMAGE_RETRY),
  };
  return { store, retry, reader: imageReader(store, cacheBytes, retry) };
}

/** Runs `action`, tried again as `retry` says; the last failure rejects with `ImageStoreError`. */
async function retried<T>(retry: ImageRetry, action: () => Promise<T>, what: string): Promise<T> {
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

/**
 * Puts each image in the store under the keys of `owner`, the log it goes to first, and gives their references in
 * order. A put that fails is tried again as `images.retry` says; the last failure rejects with `ImageStoreError`, once
 * every other put has ended, so none lands after the call. What the others put stays in the store, as every object the
 * runtime puts does, for the app to keep or delete.
 */
export async function storeImages(
  { store, retry }: RuntimeImages,
  scope: StorageScope,
  owner: string,
  images: readonly Image[],
): Promise<ImageRef[]> {
  const ownerKey = await sha256(owner);
  const settled = await Promise.allSettled(
    images.map(async ({ mimeType, data }): Promise<ImageRef> => {
      const bytes = bytesOf(data);
      const ref = `${ownerKey}/${await sha256(bytes)}`;
      const key = await imageKey(scope, ref);
      await retried(retry, () => store.put(key, bytes, mimeType), "keep an image");
      return { mimeType, ref };
    }),
  );
  return settled.map((one) => {
    if (one.status === "rejected") throw one.reason;
    return one.value;
  });
}

/** Reads images from an image store as base64, keeping the newest in memory. */
export interface ImageReader {
  /**
   * Image `ref` of `scope` as base64, or `undefined` when the store holds none. A failure to read, after the reader's
   * retries, rejects with `ImageStoreError`.
   */
  read(scope: StorageScope, ref: string): Promise<string | undefined>;
}

/**
 * Reads `store`, each failed `get` tried again as `retry` says, keeping up to `cacheBytes` of base64 of the images it
 * read last. A key always names the same bytes, so what it keeps is never other bytes than the store's, though it may
 * outlive an object the app deleted. Reads of one key under way at once share one `get`.
 */
export function imageReader(
  store: ImageStore,
  cacheBytes = IMAGE_CACHE_BYTES,
  retry: ImageRetry = IMAGE_RETRY,
): ImageReader {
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
        .then(() => retried(retry, () => store.get(key), "read an image"))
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

/** An image a model request could not read, and why. */
export interface UnreadImage {
  readonly ref: string;
  readonly error: unknown;
}

/**
 * `messages` with each image held by reference read through `read`, for one model request: its base64, or text in its
 * place, so the request is made whatever the image store does. An image `read` finds none of reads as
 * `IMAGE_UNAVAILABLE`, which `missing` lists, and one `read` rejects for as `IMAGE_UNREADABLE`, which `failed` lists.
 * Once `signal`, the request's, aborts, it rejects with the signal's reason at once, so a read that hangs holds no run
 * that is stopped; a read it leaves goes on for whoever else shares it.
 */
export async function resolveImages(
  messages: readonly Message[],
  read: (ref: string) => Promise<string | undefined>,
  signal?: AbortSignal,
): Promise<{ readonly messages: Message[]; readonly missing: string[]; readonly failed: UnreadImage[] }> {
  signal?.throwIfAborted();
  const missing: string[] = [];
  const failed: UnreadImage[] = [];
  const resolve = async (part: TextContent | ImageContent): Promise<TextContent | ImageContent> => {
    if (part.type !== "image") return part;
    const ref = refOfData(part.data);
    if (ref === undefined) return part;
    let data: string | undefined;
    try {
      data = await untilAborted(read(ref), signal);
    } catch (error) {
      if (signal?.aborted === true) throw signal.reason;
      failed.push({ ref, error });
      return { type: "text", text: IMAGE_UNREADABLE };
    }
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
  return { messages: resolved, missing, failed };
}
