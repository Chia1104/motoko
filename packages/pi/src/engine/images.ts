import { GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
import type { HookRegistration } from "@earendil-works/pi-durable";

import {
  backoffMs,
  backoffOption,
  holdsImageRefs,
  imageContentOf,
  refOfData,
  resolveImages,
  runtimeImages,
  storeImages,
  storedImageOf,
} from "@chia1104/motoko-core";
import type { Backoff, Image, ImageStoreOptions, RuntimeImages, StorageScope } from "@chia1104/motoko-core";

/** The pi runtime's `images` option: core's, and how a model request reads a failing image store again. */
export interface PiImageOptions extends ImageStoreOptions {
  /**
   * How long a model request waits before it reads a failing image store again: `firstMs`, then twice as long each
   * time, up to `maxMs`, until the store answers or the run is aborted. Each field left out takes
   * `IMAGE_READ_RETRY`'s: from 200 ms up to 30 s.
   */
  readonly readRetry?: Partial<Backoff>;
}

/** What the pi runtime's `images.readRetry` defaults to: from 200 ms, doubling, up to 30 s. */
export const IMAGE_READ_RETRY: Backoff = { firstMs: 200, maxMs: 30_000 };

/** The pi runtime's image store as its `images` option sets it up. */
export interface PiImages extends RuntimeImages {
  readonly readRetry: Backoff;
}

/** The pi runtime's `images` option, each value left out given its default. Throws a TypeError for one out of range. */
export function piImages(options: PiImageOptions): PiImages {
  return {
    ...runtimeImages(options),
    readRetry: backoffOption("images.readRetry", options.readRetry, IMAGE_READ_RETRY),
  };
}

export interface ImageHooksOptions {
  readonly scope: StorageScope;
  /** The runtime's image store, or `undefined` for a runtime that has none. */
  readonly images: PiImages | undefined;
  readonly missing: (sessionId: string, ref: string) => void;
  readonly readFailed: (sessionId: string, error: unknown) => void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * The hooks that keep a runtime's images in its image store. `afterTool` puts a model-issued call's images in the store
 * before pi-durable commits the result, which then holds them by reference; a nested call's result goes to the program
 * that made the call, so it keeps its images. A put that fails after its retries ends the call with an error result,
 * since the tool ran already. `beforeRequest` reads each image held by reference for that request alone. pi-durable
 * swallows what a hook throws and sends the request as it was, so it never throws: it reads a failing store again until
 * it answers or the run is aborted, and an image the store no longer holds becomes text. A runtime without an image
 * store gets `beforeRequest` alone, which makes text of every image held by reference, since it can read none.
 */
export function imageHooks({ scope, images, missing, readFailed }: ImageHooksOptions): HookRegistration[] {
  if (images === undefined) {
    const unreadable = hook(GenerationTask, {
      async beforeRequest({ messages }, api) {
        if (!holdsImageRefs(messages)) return undefined;
        const resolved = await resolveImages(messages, async () => undefined);
        for (const ref of resolved.missing) missing(String(api.conversationId), ref);
        return { messages: resolved.messages };
      },
    });
    return [unreadable];
  }
  const storeResult = hook(ToolTask, {
    async afterTool(call, result, api) {
      const output = result.output;
      if (call.parent !== undefined || output === undefined) return undefined;
      const inline = output.flatMap((part): Image[] => {
        if (part.type !== "image") return [];
        const image = storedImageOf(part);
        return "data" in image ? [image] : [];
      });
      if (inline.length === 0) return undefined;
      try {
        const stored = await storeImages(images, scope, String(api.conversationId), inline);
        let next = 0;
        return {
          ...result,
          output: output.map((part) =>
            part.type === "image" && refOfData(part.data) === undefined ? imageContentOf(stored.images[next++]!) : part,
          ),
        };
      } catch (error) {
        const { details: _details, ...rest } = result;
        return { ...rest, output: [{ type: "text", text: messageOf(error) }], isError: true };
      }
    },
  });
  const readRequest = hook(GenerationTask, {
    async beforeRequest({ messages }, api, context) {
      if (!holdsImageRefs(messages)) return undefined;
      const sessionId = String(api.conversationId);
      const signal = context.abortSignal;
      // A function, so a check after an await reads the signal again.
      const stopped = () => signal?.aborted === true;
      for (let retry = 0; ; retry += 1) {
        try {
          const resolved = await resolveImages(messages, (ref) => images.reader.read(scope, ref));
          for (const ref of resolved.missing) missing(sessionId, ref);
          return { messages: resolved.messages };
        } catch (error) {
          if (stopped()) throw signal!.reason;
          readFailed(sessionId, error);
          await pause(backoffMs(images.readRetry, retry), signal);
          if (stopped()) throw signal!.reason;
        }
      }
    },
  });
  return [storeResult, readRequest];
}
