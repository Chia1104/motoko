import { describe, expect, it } from "vite-plus/test";

import { assertScope, defineAgent } from "../src/index.ts";

describe("assertScope", () => {
  it("accepts kinds and names of 1 to 1024 well-formed characters", () => {
    for (const name of ["a", "Alice", "日本", "a/../b", "😀".repeat(1024), "x".repeat(1024)]) {
      expect(() => assertScope({ kind: "chat", name })).not.toThrow();
    }
  });

  it("refuses empty, overlong, ill-formed and NUL-holding parts, and non-strings", () => {
    const refused: [unknown, RegExp][] = [
      ["", /name must not be empty/],
      ["x".repeat(1025), /at most 1024 characters/],
      ["😀".repeat(1025), /at most 1024 characters/],
      ["a\uD800b", /well-formed Unicode/],
      ["\uDC00", /well-formed Unicode/],
      ["a\0b", /NUL/],
      [42, /must be a string/],
      [undefined, /must be a string/],
    ];
    for (const [name, message] of refused) {
      expect(() => assertScope({ kind: "chat", name: name as string })).toThrow(message);
    }
    expect(() => assertScope({ kind: "", name: "a" })).toThrow(/kind must not be empty/);
    expect(() => defineAgent({ kind: "a\0", instructions: "", tools: [] })).toThrow(/kind must not contain a NUL/);
  });
});
