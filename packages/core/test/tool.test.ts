import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDeferredTool, defineTool, isGated } from "../src/index.ts";
import { omitOfferedNulls, toolJsonSchema } from "../src/json-schema.ts";

describe("tool parameters", () => {
  it("offers optional parameters as nullable and drops a null the model sends", () => {
    const { schema, offered } = toolJsonSchema(
      "t",
      z.object({
        query: z.string().describe("What to find"),
        limit: z.number().optional().describe("At most"),
        tag: z.string().nullable().optional(),
        nested: z.object({ deep: z.boolean().optional() }),
      }),
    );
    expect(offered.properties).toMatchObject({
      query: { type: "string" },
      limit: { anyOf: [{ type: "number" }, { type: "null" }], description: "At most" },
      nested: { properties: { deep: { anyOf: [{ type: "boolean" }, { type: "null" }] } } },
    });
    expect(omitOfferedNulls(schema, { query: "q", limit: null, tag: null, nested: { deep: null } })).toEqual({
      query: "q",
      tag: null,
      nested: {},
    });
  });

  it("refuses parameters that are not an object", () => {
    expect(() =>
      defineTool({
        name: "bad",
        description: "",
        tier: "read",
        parameters: z.string(),
        execute: async () => ({ text: "" }),
      }),
    ).toThrow(/object of parameters/);
  });

  it("refuses a deferred tool deadline that is not a positive number of milliseconds", () => {
    const spec = {
      name: "ask",
      description: "Ask another person",
      tier: "ask",
      parameters: z.object({ question: z.string() }),
      async start() {
        return undefined;
      },
    };
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => defineDeferredTool({ ...spec, timeoutMs })).toThrow(TypeError);
    }
    expect(defineDeferredTool(spec)).toMatchObject({
      kind: "deferred",
      replay: "safe",
      timeoutMs: 24 * 60 * 60 * 1000,
      label: "ask",
    });
  });

  it("replaces an agent's approval policy with a session's tiers, or adds and removes tiers of it", () => {
    const lookup = defineTool({
      name: "lookup",
      description: "Look up",
      tier: "read",
      parameters: z.object({}),
      execute: async () => ({ text: "" }),
    });
    const remove = defineTool({
      name: "remove",
      description: "Remove",
      tier: "write",
      parameters: z.object({}),
      execute: async () => ({ text: "" }),
    });
    const agent = defineAgent({
      kind: "notes",
      instructions: "",
      tools: [lookup, remove],
      policy: { requiresApproval: ["write"] },
    });
    const gatedIn = (name: string, rule: Parameters<typeof isGated>[2]) =>
      isGated(agent, agent.tool(name) ?? { name }, rule);
    expect([gatedIn("remove", []), gatedIn("lookup", [])]).toEqual([false, false]);
    expect([gatedIn("remove", ["read"]), gatedIn("lookup", ["read"])]).toEqual([false, true]);
    expect(gatedIn("lookup", { add: ["read"] })).toBe(true);
    expect(gatedIn("remove", { remove: ["write"] })).toBe(false);
    expect(gatedIn("remove", { add: ["read"] })).toBe(true);
    expect([gatedIn("clock", []), gatedIn("clock", { remove: ["read", "write"] })]).toEqual([true, true]);
  });
});
