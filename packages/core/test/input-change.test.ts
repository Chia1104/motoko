// Each test expects what the core docs' "What a session runs with" says of a message's change.

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool, mergedChange, refusedConfigure, storedInputChange } from "../src/index.ts";

const lookup = defineTool({
  name: "lookup",
  description: "Look up a note",
  tier: "read",
  parameters: z.object({}),
  execute: async () => ({ text: "note" }),
});
const agent = defineAgent({ kind: "notes", instructions: "You keep notes.", tools: [lookup] });
const fallback = { provider: "p", modelId: "fallback" };

describe("storedInputChange", () => {
  it("copies what a change names, with null for a model resolved to the model a new session gets", () => {
    expect(storedInputChange(agent, { thinkingLevel: "high", maxTurns: 2, tools: ["lookup"] }, fallback)).toEqual({
      thinkingLevel: "high",
      maxTurns: 2,
      tools: ["lookup"],
    });
    expect(
      storedInputChange(agent, { model: null, thinkingLevel: null, maxTurns: null, tools: null }, fallback),
    ).toEqual({ model: fallback, thinkingLevel: null, maxTurns: null, tools: null });
    expect(storedInputChange(agent, {}, fallback)).toBeUndefined();
  });

  it("refuses what configure refuses", () => {
    // SAFETY: a JavaScript caller's values, which the types refuse.
    for (const change of [null, [], "high"] as never[]) {
      expect(() => storedInputChange(agent, change, fallback)).toThrow(TypeError);
    }
    expect(() => storedInputChange(agent, { tools: ["unknown"] }, fallback)).toThrow(TypeError);
    expect(() => storedInputChange(agent, { model: null }, undefined)).toThrow(TypeError);
    for (const maxTurns of [0, 1.5, Number.NaN]) {
      expect(() => storedInputChange(agent, { maxTurns }, fallback)).toThrow(RangeError);
    }
  });
});

describe("mergedChange", () => {
  it("takes a later input's field over an earlier one's, and is undefined for no change", () => {
    expect(mergedChange([{ thinkingLevel: "low", maxTurns: 3 }, undefined, { thinkingLevel: null }])).toEqual({
      thinkingLevel: null,
      maxTurns: 3,
    });
    expect(mergedChange([undefined])).toBeUndefined();
  });
});

describe("refusedConfigure", () => {
  it("refuses a steer's configure, and nothing else", () => {
    const configure = { thinkingLevel: "high" } as const;
    expect(refusedConfigure({ text: "t", requestId: "r", whenBusy: "steer", configure })).toBeDefined();
    expect(refusedConfigure({ text: "t", requestId: "r", whenBusy: "queue", configure })).toBeUndefined();
    expect(refusedConfigure({ text: "t", requestId: "r", whenBusy: "steer" })).toBeUndefined();
  });
});
