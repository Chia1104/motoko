import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineTool } from "../src/index.ts";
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
});
