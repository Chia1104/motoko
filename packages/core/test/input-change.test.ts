// Each test expects what the core docs' "What a session runs with" says of a message's change.

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool, mergedChange, storedInputChange } from "../src/index.ts";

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
    for (const limit of [0, 1.5, Number.NaN]) {
      expect(() => storedInputChange(agent, { maxTurns: limit }, fallback)).toThrow(RangeError);
      expect(() => storedInputChange(agent, { maxToolCalls: limit }, fallback)).toThrow(RangeError);
    }
    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => storedInputChange(agent, { maxRunCost: limit }, fallback)).toThrow(RangeError);
    }
    expect(storedInputChange(agent, { maxRunCost: 0.05 }, fallback)).toEqual({ maxRunCost: 0.05 });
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
