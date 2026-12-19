// Each test expects what the core docs' "Definitions" says.

import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDeferredTool, defineTool, isGated, validated } from "../src/index.ts";
import type { JsonObject, JsonValue, Schema } from "../src/index.ts";
import { ASYNC_SCHEMA, omitOfferedNulls, toolJsonSchema } from "../src/schema.ts";

/** A schema of no library, which implements Standard Schema and Standard JSON Schema itself. */
const point = (validate: Schema<{ x: number }>["~standard"]["validate"]): Schema<{ x: number }> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate,
    jsonSchema: {
      input: () => ({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { x: { type: "number" } },
        required: ["x"],
      }),
      output: () => ({ type: "object", properties: { x: { type: "number" } }, required: ["x"] }),
    },
  },
});

const checkX = (value: unknown) =>
  typeof value === "object" && value !== null && typeof (value as { x?: unknown }).x === "number"
    ? { value: value as { x: number } }
    : { issues: [{ message: "Expected a number", path: [{ key: "x" }] }] };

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

  it("offers and drops the nulls of optional parameters in tuples, records, unions and recursive schemas", () => {
    const leaf = z.object({ note: z.string().optional() });
    const node = z.object({
      note: z.string().optional(),
      get children() {
        return z.array(node).optional();
      },
    });
    const parameters = z.object({
      pair: z.tuple([leaf, z.number()]),
      byName: z.record(z.string(), leaf),
      shape: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("a"), note: z.string().optional() }),
        z.object({ kind: z.literal("b"), size: z.number() }),
      ]),
      maybe: leaf.nullable(),
      tree: node,
    });
    const { schema, offered } = toolJsonSchema("t", parameters);
    const nullable = { anyOf: [{ type: "string" }, { type: "null" }] };
    expect(offered).toMatchObject({
      properties: {
        pair: { prefixItems: [{ properties: { note: nullable } }, { type: "number" }] },
        byName: { additionalProperties: { properties: { note: nullable } } },
        shape: { oneOf: [{ properties: { note: nullable } }, { required: ["kind", "size"] }] },
        maybe: { anyOf: [{ properties: { note: nullable } }, { type: "null" }] },
      },
    });
    expect(Object.values(offered.$defs ?? {})).toMatchObject([
      { properties: { note: nullable, children: { anyOf: [{ type: "array" }, { type: "null" }] } } },
    ]);
    const args = {
      pair: [{ note: null }, 1],
      byName: { x: { note: null } },
      shape: { kind: "a", note: null },
      maybe: null,
      tree: { note: null, children: [{ note: null, children: null }] },
    };
    expect(validated(parameters, args).success).toBe(false);
    const cleaned = omitOfferedNulls(schema, args);
    expect(cleaned).toEqual({
      pair: [{}, 1],
      byName: { x: {} },
      shape: { kind: "a" },
      maybe: null,
      tree: { children: [{}] },
    });
    expect(validated(parameters, cleaned).success).toBe(true);
    // A record's value is no optional property, so its null stays for the schema to refuse.
    expect(omitOfferedNulls(schema, { byName: { y: null } })).toEqual({ byName: { y: null } });
  });

  it("keeps a property optional in an allOf only while no branch requires it, and in an anyOf in a branch that does not", () => {
    const branches: JsonValue[] = [
      { properties: { x: { type: "string" }, y: { type: "string" } } },
      { properties: { x: { type: "string" } }, required: ["x"] },
    ];
    const nullable = { anyOf: [{ type: "string" }, { type: "null" }] };
    const of = (document: JsonObject): Schema => ({
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value }),
        jsonSchema: { input: () => document, output: () => document },
      },
    });
    const all = toolJsonSchema("all", of({ type: "object", allOf: branches }));
    expect(all.offered.allOf).toEqual([
      { properties: { x: { type: "string" }, y: nullable } },
      { properties: { x: { type: "string" } }, required: ["x"] },
    ]);
    expect(omitOfferedNulls(all.schema, { x: null, y: null })).toEqual({ x: null });
    const any = toolJsonSchema("any", of({ type: "object", anyOf: branches }));
    expect(any.offered.anyOf).toEqual([
      { properties: { x: nullable, y: nullable } },
      { properties: { x: { type: "string" } }, required: ["x"] },
    ]);
    expect(omitOfferedNulls(any.schema, { x: null, y: null })).toEqual({});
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
    ).toThrow(/parameters must be an object schema/);
  });

  it("takes a schema of any library that implements Standard Schema and Standard JSON Schema", () => {
    const plot = defineTool({
      name: "plot",
      description: "Plot a point",
      tier: "read",
      parameters: point(checkX),
      async execute({ x }) {
        return { text: String(x) };
      },
    });
    expectTypeOf<Parameters<typeof plot.execute>[0]>().toEqualTypeOf<{ x: number }>();
    expect(plot.jsonSchema.schema).toEqual({ type: "object", properties: { x: { type: "number" } }, required: ["x"] });
    expect(validated(plot.parameters, { x: 1 })).toEqual({ success: true, data: { x: 1 } });
    expect(validated(plot.parameters, { x: "one" })).toEqual({ success: false, error: "x: Expected a number" });
  });

  it("gives a schema's issues a line each, at their paths, with the schema's output", () => {
    const search = z.object({ query: z.string(), tags: z.array(z.string()), limit: z.string().transform(Number) });
    const failed = validated(search, { query: 1, tags: ["a", 2], limit: "3" });
    expect(failed.success ? [] : failed.error.split("\n")).toEqual([
      expect.stringMatching(/^query: ./),
      expect.stringMatching(/^tags\.1: ./),
    ]);
    expect(validated(search, { query: "q", tags: [], limit: "3" })).toEqual({
      success: true,
      data: { query: "q", tags: [], limit: 3 },
    });
  });

  it("fails every value of a schema that validates asynchronously", () => {
    expect(
      validated(
        point(async (value) => checkX(value)),
        { x: 1 },
      ),
    ).toEqual({ success: false, error: ASYNC_SCHEMA });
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
