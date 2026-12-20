// Each test expects what the core docs' "Listing and naming sessions" says of a listed session's status.

import { describe, expect, it } from "vite-plus/test";

import { listedStatus } from "../src/index.ts";
import type { RunStatus } from "../src/index.ts";

describe("listedStatus", () => {
  const parents = new Map([
    ["child", "root"],
    ["grandchild", "child"],
  ]);
  const parentOf = (id: string) => parents.get(id);

  it("is a session's own status, idle when it is not listed, and awaiting_approval while a descendant waits", () => {
    const statuses = new Map<string, RunStatus>([
      ["root", "running"],
      ["grandchild", "awaiting_approval"],
      ["other", "running"],
    ]);
    expect(listedStatus("root", statuses, parentOf)).toBe("awaiting_approval");
    expect(listedStatus("other", statuses, parentOf)).toBe("running");
    expect(listedStatus("idle", statuses, parentOf)).toBe("idle");
    expect(listedStatus("root", new Map([["child", "running"]]), parentOf)).toBe("idle");
  });
});
