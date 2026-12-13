import type { ImageStore } from "@chia1104/motoko-core";

/**
 * An image store on an R2 bucket binding. Each image is an object under the runtime's key, with its type as the
 * object's `Content-Type`, so a Worker that serves the bucket serves the image as it is. The bucket's lifecycle rules,
 * or the app, delete the objects.
 */
export function r2ImageStore(bucket: R2Bucket): ImageStore {
  return {
    async put(key, bytes, mimeType) {
      await bucket.put(key, bytes, { httpMetadata: { contentType: mimeType } });
    },
    async get(key) {
      const object = await bucket.get(key);
      return object === null ? undefined : new Uint8Array(await object.arrayBuffer());
    },
  };
}
