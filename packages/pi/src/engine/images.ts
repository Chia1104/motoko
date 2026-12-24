import { GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
import type { HookRegistration, ToolExecutionResult } from "@earendil-works/pi-durable";

import {
  holdsImageRefs,
  imageContentOf,
  ImageStoreError,
  refOfData,
  resolveImages,
  storeImages,
  storedImageOf,
  untilAborted,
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
 * A tool result with its images in the image store, held by reference. A put that fails after its retries makes it an
 * error result, since what made the images ran already.
 */
export async function withStoredImages(
  images: RuntimeImages,
  scope: StorageScope,
  sessionId: string,
  result: ToolExecutionResult,
): Promise<ToolExecutionResult> {
  const output = result.output ?? [];
  const inline = output.flatMap((part): Image[] => {
    if (part.type !== "image") return [];
    const image = storedImageOf(part);
    return "data" in image ? [image] : [];
  });
  if (inline.length === 0) return result;
  try {
    const stored = await storeImages(images, scope, sessionId, inline);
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
}

/**
 * A tool result with the images it holds by reference read from the image store. Rejects with an `ImageStoreError` when
 * the store no longer holds one, or fails to give it after its retries, and with `signal`'s reason once it aborts.
 */
export async function withReadImages(
  images: RuntimeImages | undefined,
  scope: StorageScope,
  result: ToolExecutionResult,
  signal: AbortSignal | undefined,
): Promise<ToolExecutionResult> {
  if (result.output === undefined) return result;
  const read = result.output.map(async (part) => {
    const ref = part.type === "image" ? refOfData(part.data) : undefined;
    if (part.type !== "image" || ref === undefined) return part;
    const data = await images?.reader.read(scope, ref);
    if (data === undefined) throw new ImageStoreError("The image store no longer holds an image of the result");
    return { ...part, data };
  });
  return { ...result, output: await untilAborted(Promise.all(read), signal) };
}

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
      if (call.parent !== undefined) return undefined;
      return withStoredImages(images, scope, String(api.conversationId), result);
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
