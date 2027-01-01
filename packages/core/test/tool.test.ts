// Each test expects what the core docs' "Definitions" says.

import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as z from "zod";
import * as zm from "zod/mini";

import {
  agentsOf,
  defineAgent,
  defineDeferredTool,
  defineDelegate,
  defineTool,
  finishDelegate,
  isGated,
  startDelegate,
  validated,
} from "../src/index.ts";
import type {
  DelegateContext,
  DelegateTasks,
  DelegateTasksWithState,
  JsonObject,
  JsonValue,
  Schema,
  ToolResult,
} from "../src/index.ts";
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

  it("drops the nulls of a deep value of a recursive union in time its depth does not multiply", () => {
    const node: z.ZodType = z.union([
      z.object({
        kind: z.literal("a"),
        note: z.string().optional(),
        get children() {
          return z.array(node).optional();
        },
      }),
      z.object({
        kind: z.literal("b"),
        get children() {
          return z.array(node).optional();
        },
      }),
    ]);
    const { schema } = toolJsonSchema("t", z.object({ tree: node }));
    const tree = (depth: number, note?: null): JsonValue => ({
      kind: "a",
      ...(note === null && { note }),
      ...(depth > 0 && { children: [tree(depth - 1, note)] }),
    });
    expect(omitOfferedNulls(schema, { tree: tree(200, null) })).toEqual({ tree: tree(200) });
  });

  it("drops the nulls of a long list of a wide recursive union in time its branches do not multiply", () => {
    const node: z.ZodType = z.union(
      Array.from({ length: 40 }, () =>
        z.object({
          note: z.string().optional(),
          get children() {
            return z.array(node.describe("A child")).optional();
          },
        }),
      ),
    );
    const { schema } = toolJsonSchema("t", z.object({ tree: node }));
    const children = (note?: null) => Array.from({ length: 2000 }, () => ({ ...(note === null && { note }) }));
    expect(omitOfferedNulls(schema, { tree: { children: children(null) } })).toEqual({
      tree: { children: children() },
    });
  });

  it("drops a null by the branches of a union that the object's const and enum properties leave open", () => {
    const parameters = z.object({
      shape: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("a"), note: z.string().optional() }),
        z.object({ kind: z.enum(["b", "c"]), note: z.string().nullable() }),
      ]),
    });
    const { schema } = toolJsonSchema("t", parameters);
    const cleaned = omitOfferedNulls(schema, { shape: { kind: "a", note: null } });
    expect(cleaned).toEqual({ shape: { kind: "a" } });
    expect(validated(parameters, cleaned).success).toBe(true);
    expect(omitOfferedNulls(schema, { shape: { kind: "c", note: null } })).toEqual({
      shape: { kind: "c", note: null },
    });
    // No branch takes the object, so every branch reads it: one of them accepts the null.
    expect(omitOfferedNulls(schema, { shape: { kind: "z", note: null } })).toEqual({
      shape: { kind: "z", note: null },
    });
  });

  it("follows a $ref to a definition whose name holds a percent sign, written as it is or percent-encoded", () => {
    const leaf = z.object({ note: z.string().optional() }).meta({ id: "50%off" });
    const { schema, offered } = toolJsonSchema("t", z.object({ x: leaf, y: leaf }));
    expect(schema.properties).toMatchObject({ x: { $ref: "#/$defs/50%off" } });
    expect(offered.$defs).toMatchObject({ "50%off": { properties: { note: { anyOf: [{}, { type: "null" }] } } } });
    expect(omitOfferedNulls(schema, { x: { note: null }, y: {} })).toEqual({ x: {}, y: {} });
    const encoded: JsonObject = {
      type: "object",
      properties: { x: { $ref: "#/$defs/a%20b" } },
      $defs: { "a b": { type: "object", properties: { note: { type: "string" } } } },
    };
    expect(omitOfferedNulls(encoded, { x: { note: null } })).toEqual({ x: {} });
  });

  it("keeps a __proto__ key the model sends as a key, which sets nothing the arguments inherit", () => {
    const parameters = z.object({ data: z.record(z.string(), z.unknown()), opt: z.string().optional() });
    const { schema } = toolJsonSchema("t", parameters);
    const args: unknown = JSON.parse('{"data":{"__proto__":{"a":1},"b":2},"__proto__":{"opt":"smuggled"},"opt":null}');
    const cleaned = omitOfferedNulls(schema, args) as { data: object; opt?: string };
    expect(Object.keys(cleaned)).toEqual(["data", "__proto__"]);
    expect(Object.keys(cleaned.data)).toEqual(["__proto__", "b"]);
    expect([Object.getPrototypeOf(cleaned), Object.getPrototypeOf(cleaned.data)]).toEqual([
      Object.prototype,
      Object.prototype,
    ]);
    expect(cleaned.opt).toBeUndefined();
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

  it("refuses a schema without Standard JSON Schema, and lets a schema's own refusal to convert through", () => {
    const tool = { name: "bad", description: "", tier: "read", execute: async () => ({ text: "" }) };
    // SAFETY: a cast is how such a schema passes the types.
    const validatesOnly = zm.object({ x: zm.number() }) as unknown as Schema<{ x: number }>;
    expect(() => defineTool({ ...tool, parameters: validatesOnly })).toThrow(
      /Tool `bad`'s parameters must implement Standard JSON Schema/,
    );
    expect(() => defineAgent({ kind: "a", instructions: "", tools: [], output: validatesOnly })).toThrow(
      /Agent `a`'s output must implement Standard JSON Schema/,
    );
    const dated = z.object({ at: z.date() });
    expect(() => defineTool({ ...tool, parameters: dated })).toThrow(/Date cannot be represented/);
    expect(() => defineAgent({ kind: "a", instructions: "", tools: [], output: dated })).toThrow(
      /Date cannot be represented/,
    );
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

  it("fails a value with what a validation throws, and with the promise a zod check or transform that throws returns", () => {
    const thrown = point(() => {
      throw new Error("No such point");
    });
    expect(validated(thrown, { x: 1 })).toEqual({ success: false, error: "No such point" });
    const parsing = z.object({ json: z.string().transform((text): unknown => JSON.parse(text)) });
    expect(validated(parsing, { json: "{}" })).toEqual({ success: true, data: { json: {} } });
    expect(validated(parsing, { json: "{" })).toEqual({ success: false, error: ASYNC_SCHEMA });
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

  it("has its tools' tiers and those it declares, each a non-empty string other than `unknown`", () => {
    const lookup = defineTool({
      name: "lookup",
      description: "Look up",
      tier: "read",
      parameters: z.object({}),
      execute: async () => ({ text: "" }),
    });
    const agent = { kind: "notes", instructions: "", tools: [lookup] };
    expect([...defineAgent(agent).tiers]).toEqual(["read"]);
    expect([...defineAgent({ ...agent, tiers: ["network", "read"] }).tiers]).toEqual(["read", "network"]);
    expect(() => defineAgent({ ...agent, tiers: [""] })).toThrow(
      new TypeError("Agent `notes` declares a tier that is not a non-empty string"),
    );
    expect(() => defineAgent({ ...agent, tiers: ["unknown"] })).toThrow(
      new TypeError(
        "Agent `notes` declares tier `unknown`, which is that of a tool without one, and no rule may name it",
      ),
    );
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
    const byName = { ...agent, policy: { requiresApproval: (_tier: string, name: string) => name === "lookup" } };
    expect([lookup, remove, { name: "clock" }].map((tool) => isGated(byName, tool))).toEqual([true, false, true]);
  });
});

describe("agentsOf", () => {
  it("gives every agent the roots reach, and refuses two definitions of one kind, wherever delegates reach them", () => {
    const agent = (kind: string, ...subAgents: ReturnType<typeof defineAgent>[]) =>
      defineAgent({
        kind,
        instructions: "",
        tools: subAgents.map((sub) => defineDelegate({ name: "ask", description: "Ask", tier: "read", agent: sub })),
      });
    const helper = agent("helper");
    const chief = agent("chief", helper);
    expect([...agentsOf([chief, agent("other", helper), helper]).keys()]).toEqual(["chief", "helper", "other"]);
    const two = new TypeError("Two agent definitions of kind `helper`");
    expect(() => agentsOf([chief, agent("helper")])).toThrow(two);
    expect(() => agentsOf([chief, agent("other", agent("helper"))])).toThrow(two);
  });
});

describe("a delegate", () => {
  const helper = defineAgent({ kind: "helper", instructions: "", tools: [] });
  const other = defineAgent({ kind: "other", instructions: "", tools: [] });
  const noContext = async (): Promise<DelegateContext> => {
    throw new Error("A delegate without a start needs no ports");
  };
  const context = async () => ({}) as DelegateContext;
  const starting = (started: DelegateTasks<JsonValue>) =>
    defineDelegate({
      name: "council",
      description: "Ask the council",
      tier: "read",
      parameters: z.object({ question: z.string() }),
      agents: [helper],
      start: async () => started as DelegateTasks,
      finish: async (_args, { answers }) => ({ text: String(answers.length) }),
    });

  it("without a start hands its one agent the task the model writes, and returns or throws what came of it", async () => {
    const tool = defineDelegate({ name: "help", description: "Ask for help", tier: "read", agent: helper });
    expect(tool.agents).toEqual([helper]);
    expect(await startDelegate(tool, { task: "Look" }, noContext)).toEqual({
      tasks: [{ key: "helper", agent: "helper", task: "Look" }],
      state: null,
    });
    const answer = { key: "helper", agent: "helper", sessionId: "1", text: "Found.", isError: false };
    expect(await finishDelegate(tool, {}, { answers: [answer], state: null }, noContext)).toEqual({ text: "Found." });
    const failed = { ...answer, text: "It was stopped.", isError: true };
    await expect(finishDelegate(tool, {}, { answers: [failed], state: null }, noContext)).rejects.toThrow(
      "It was stopped.",
    );
  });

  it("refuses the tasks of a start that no runtime takes", async () => {
    const task = { agent: helper, task: "Look" };
    const refused: [DelegateTasks<JsonValue>, RegExp][] = [
      [{ tasks: [] }, /started no task/],
      [{ tasks: [task, task] }, /two tasks the key `helper`/],
      [{ tasks: [{ agent: other, task: "Look" }] }, /`other`, which is not one of its agents/],
      ...[0, 1.5, Number.NaN, 2 ** 53].map((maxTurns): [DelegateTasks<JsonValue>, RegExp] => [
        { tasks: [{ ...task, maxTurns }] },
        /task `helper` a `maxTurns` of .*, not an integer of 1 or more/,
      ]),
      [{ tasks: [{ ...task, maxToolCalls: 0 }] }, /task `helper` a `maxToolCalls` of 0, not an integer of 1 or more/],
      [{ tasks: [{ ...task, maxRunCost: 0 }] }, /task `helper` a `maxRunCost` of 0, not a finite number above 0/],
      ...["ultra", "toString", null].map((thinkingLevel): [DelegateTasks<JsonValue>, RegExp] => [
        { tasks: [{ ...task, thinkingLevel: thinkingLevel as "off" }] },
        /task `helper` a `thinkingLevel` of .*, not one of off, minimal, low, medium, high, xhigh, max/,
      ]),
      [{ tasks: [task], state: new Date() as unknown as JsonValue }, /a state that is not JSON/],
    ];
    for (const [started, message] of refused) {
      const starts = startDelegate(starting(started), { question: "Which?" }, context);
      await expect(starts).rejects.toThrow(TypeError);
      await expect(starts).rejects.toThrow(message);
    }
    expect(() =>
      defineDelegate({
        name: "council",
        description: "Ask nobody",
        tier: "read",
        parameters: z.object({}),
        agents: [],
        start: async () => ({ tasks: [] }),
        finish: async () => ({ text: "" }),
      }),
    ).toThrow(new TypeError("Delegate `council` needs an agent"));
  });

  it("types finish by its parameters and by the state its start gives", () => {
    defineDelegate({
      name: "council",
      description: "Ask the council",
      tier: "read",
      parameters: z.object({ question: z.string() }),
      agents: [helper],
      start: async ({ question }) => ({ tasks: [{ agent: helper, task: question }], state: { asked: question } }),
      finish: async ({ question }, { state }) => {
        expectTypeOf(question).toEqualTypeOf<string>();
        expectTypeOf(state).toEqualTypeOf<{ asked: string }>();
        return { text: state.asked };
      },
    });
    const spec = { name: "council", description: "Ask the council", tier: "read", parameters: z.object({}) };
    defineDelegate({
      ...spec,
      agents: [helper],
      start: async () => ({ tasks: [{ agent: helper, task: "Look" }] }),
      finish: async () => ({ text: "" }),
    });
    defineDelegate({
      ...spec,
      agents: [helper],
      start: async (): Promise<DelegateTasks | ToolResult> => ({ tasks: [{ agent: helper, task: "Look" }] }),
      finish: async () => ({ text: "" }),
    });
    defineDelegate({
      ...spec,
      agents: [helper],
      start: async (): Promise<DelegateTasksWithState<{ needed: number }> | ToolResult> => ({
        tasks: [{ agent: helper, task: "Look" }],
        state: { needed: 2 },
      }),
      finish: async (_args, { state }) => {
        expectTypeOf(state).toEqualTypeOf<{ needed: number }>();
        return { text: "" };
      },
    });
    defineDelegate({
      ...spec,
      agents: [helper],
      start: async () =>
        // @ts-expect-error -- a start that gives a state on one path gives it on every path, since finish reads it
        Math.random() > 0.5
          ? { tasks: [{ agent: helper, task: "Look" }] }
          : { tasks: [{ agent: helper, task: "Look" }], state: { needed: 2 } },
      finish: async () => ({ text: "" }),
    });
  });
});
