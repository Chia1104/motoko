import { GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
import type { HookRegistration } from "@earendil-works/pi-durable";

import {
  holdsImageRefs,
  imageContentOf,
  refOfData,
  resolveImages,
  storeImages,
  storedImageOf,
} from "@chia1104/motoko-core";
import type { Image, RuntimeImages, StorageScope, UnreadImage } from "@chia1104/motoko-core";

export interface ImageHooksOptions {
  readonly scope: StorageScope;
  /** The runtime's image store, or `undefined` for a runtime that has none. */
  readonly images: RuntimeImages | undefined;
  readonly missing: (sessionId: string, ref: string) => void;
  readonly readFailed: (sessionId: string, image: UnreadImage) => void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The hooks that keep a runtime's images in its image store. `afterTool` puts a model-issued call's images in the store
 * before pi-durable commits the result, which then holds them by reference; a nested call's result goes to the program
 * that made the call, so it keeps its images. A put that fails after its retries ends the call with an error result,
 * since the tool ran already. `beforeRequest` reads each image held by reference for that request alone, each failed
 * read tried again as `images.retry` says; an image the store no longer holds, or fails to give, becomes text, so the
 * request is made and the model knows the image was there. An abort of the run stops the reads at once. A runtime
 * without an image store gets `beforeRequest` alone, which makes text of every image held by reference, since it can
 * read none.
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
            part.type === "image" && refOfData(part.data) === undefined ? imageContentOf(stored[next++]!) : part,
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
      // An abort rejects at once, and pi-durable then ends the request, whose run is aborted, rather than sending it.
      const resolved = await resolveImages(messages, (ref) => images.reader.read(scope, ref), context.abortSignal);
      for (const ref of resolved.missing) missing(sessionId, ref);
      for (const image of resolved.failed) readFailed(sessionId, image);
      return { messages: resolved.messages };
    },
  });
  return [storeResult, readRequest];
}
