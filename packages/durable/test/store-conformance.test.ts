import { describe, expect, it } from "vite-plus/test";

import { memorySessionStore } from "../src/store.ts";
import type { SessionDoc } from "../src/store.ts";
import "../examples/store-conformance.ts";

describe("memorySessionStore", () => {
  it("writes nothing of an import with a session it cannot copy", async () => {
    const store = memorySessionStore();
    const scope = { kind: "agent", name: "uncopied" };
    const doc: SessionDoc = {
      createdAt: 1,
      updatedAt: 1,
      model: { provider: "p", modelId: "m" },
      providerSessionId: "provider-1",
      head: 0,
      active: false,
      queue: [],
      submissions: {},
    };
    // A proxy serializes as JSON, but structuredClone cannot copy it.
    const proxied = { ...doc, metadata: new Proxy({ project: "p" }, {}) };
    await expect(
      store.import(scope, [
        { id: "s-1", doc, entries: [] },
        { id: "s-2", doc: proxied, entries: [] },
      ]),
    ).rejects.toThrow();
    expect(await store.list(scope)).toEqual([]);
    expect(await store.import(scope, [{ id: "s-1", doc, entries: [] }])).toBe(true);
  });
});
