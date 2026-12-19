import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec";

import type { JsonObject, JsonValue } from "./json.ts";

/**
 * A schema of any library that implements both Standard Schema, which validates a value, and Standard JSON Schema,
 * which gives the JSON Schema the model is offered, such as zod. Its validation must be synchronous.
 */
export interface Schema<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1.Props<Input, Output> & StandardJSONSchemaV1.Props<Input, Output>;
}

/** The type of a value that `S` validated, with its transforms applied. */
export type SchemaOutput<S extends Schema> = StandardSchemaV1.InferOutput<S>;

/** The JSON Schema dialect every schema is converted to. */
export const JSON_SCHEMA_TARGET = "draft-2020-12";

/**
 * Parameters as the JSON Schema that the runtime validates and coerces a call's arguments against.
 *
 * Optional parameters are offered to the model as nullable, and a `null` it sends for one is dropped before
 * validation. Otherwise a model that fills every field invents a value for one it meant to leave out. A parameter that
 * is itself nullable keeps its `null`. The schema's own validation follows, which applies what JSON Schema cannot
 * express and types the arguments.
 */
export interface ToolJsonSchema {
  /** The schema as written, for the input side. */
  readonly schema: JsonObject;
  /** What the model is offered, which is `schema` with its optional properties made nullable. */
  readonly offered: JsonObject;
}

export function toolJsonSchema(name: string, parameters: Schema): ToolJsonSchema {
  const json = asObject(parameters["~standard"].jsonSchema.input({ target: JSON_SCHEMA_TARGET }));
  if (json?.type !== "object") {
    throw new TypeError(`Tool \`${name}\`'s parameters must be an object schema`);
  }
  const { $schema: _dialect, ...schema } = json;
  return { schema, offered: offerNull(schema) };
}

/** What a schema reads when its validation returns a promise. */
export const ASYNC_SCHEMA =
  "The schema validates asynchronously, and Motoko takes only schemas that validate synchronously";

/**
 * `value` as `schema` validated it: the schema's output, or its issues as the error the model reads, a line each. A
 * schema whose validation returns a promise fails every value, since every runtime validates synchronously.
 */
export function validated<S extends Schema>(
  schema: S,
  value: unknown,
): { readonly success: true; readonly data: SchemaOutput<S> } | { readonly success: false; readonly error: string } {
  const result = schema["~standard"].validate(value);
  if ("then" in result) {
    result.then(undefined, () => undefined);
    return { success: false, error: ASYNC_SCHEMA };
  }
  if (result.issues !== undefined) return { success: false, error: issuesText(result.issues) };
  // SAFETY: the value is what `S` validated, which `S`'s types name.
  return { success: true, data: result.value as SchemaOutput<S> };
}

const issuesText = (issues: readonly StandardSchemaV1.Issue[]): string =>
  issues
    .map(({ message, path }) => {
      const at = (path ?? []).map((part) => String(typeof part === "object" ? part.key : part)).join(".");
      return at === "" ? message : `${at}: ${message}`;
    })
    .join("\n");

const asObject = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;

const asArray = (value: unknown): JsonValue[] | undefined =>
  Array.isArray(value) ? (value as JsonValue[]) : undefined;

const acceptsNull = (schema: JsonObject): boolean => {
  const { type } = schema;
  if (type === "null") return true;
  if (Array.isArray(type) && type.includes("null")) return true;
  const branches = asArray(schema.anyOf) ?? asArray(schema.oneOf);
  return (
    branches?.some((branch) => {
      const object = asObject(branch);
      return object !== undefined && acceptsNull(object);
    }) ?? false
  );
};

const requiredOf = (schema: JsonObject): ReadonlySet<string> =>
  new Set((asArray(schema.required) ?? []).flatMap((key) => (typeof key === "string" ? [key] : [])));

function offerNull(schema: JsonObject): JsonObject {
  const next: Record<string, JsonValue> = { ...schema };
  const items = asObject(schema.items);
  if (items) next.items = offerNull(items);
  const properties = asObject(schema.properties);
  if (properties) {
    const required = requiredOf(schema);
    next.properties = Object.fromEntries(
      Object.entries(properties).map(([key, value]) => {
        const property = asObject(value);
        if (!property) return [key, value];
        const inner = offerNull(property);
        if (required.has(key) || acceptsNull(inner)) return [key, inner];
        const { description, default: fallback, ...rest } = inner;
        return [
          key,
          {
            anyOf: [rest, { type: "null" }],
            ...(description !== undefined && { description }),
            ...(fallback !== undefined && { default: fallback }),
          },
        ];
      }),
    );
  }
  return next;
}

export function omitOfferedNulls(schema: JsonObject, value: unknown): unknown {
  const items = asObject(schema.items);
  const list = asArray(value);
  if (items && list) return list.map((item) => omitOfferedNulls(items, item));
  const properties = asObject(schema.properties);
  const record = asObject(value);
  if (!properties || !record) return value;
  const required = requiredOf(schema);
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const property = asObject(properties[key]);
    if (!property) cleaned[key] = entry;
    else if (entry !== null) cleaned[key] = omitOfferedNulls(property, entry);
    else if (required.has(key) || acceptsNull(property)) cleaned[key] = null;
  }
  return cleaned;
}
