import type { ImageStore } from "@chia1104/motoko-core";

/**
 * An image store on an R2 bucket binding. Each image is an object under the runtime's key, with its type as the
 * object's `Content-Type`, so a Worker that serves the bucket serves the image as it is. `deletePrefix` lists the
 * prefix's objects, a page at a time, and deletes each page in one call.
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
    async deletePrefix(prefix) {
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix, ...(cursor !== undefined && { cursor }) });
        if (page.objects.length > 0) await bucket.delete(page.objects.map((object) => object.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);
    },
  };
}
