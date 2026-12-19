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
  return { schema, offered: offerNull(schema, schema) };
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

/** `value` as a list of the one object it is, or of none. */
const oneObject = (value: JsonValue | undefined): JsonObject[] => {
  const object = asObject(value);
  return object === undefined ? [] : [object];
};

const objectsOf = (value: JsonValue | undefined): JsonObject[] => (asArray(value) ?? []).flatMap(oneObject);

/** The schema a `$ref` within the document points to, by its JSON Pointer. */
function resolve(root: JsonObject, ref: string): JsonObject | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let at: JsonObject | undefined = root;
  for (const part of ref.slice(2).split("/")) {
    at = asObject(at?.[decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~")]);
  }
  return at;
}

/**
 * `schema` and every schema its `$ref`, `allOf`, `anyOf` and `oneOf` reach, each once: the schemas that may apply
 * where `schema` does. Taking all of them, whichever branch a value takes, keeps every null that one of them accepts.
 */
function reachable(root: JsonObject, schema: JsonObject, seen = new Set<JsonObject>()): JsonObject[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const ref = typeof schema.$ref === "string" ? resolve(root, schema.$ref) : undefined;
  const branches = [
    ...(ref === undefined ? [] : [ref]),
    ...objectsOf(schema.allOf),
    ...objectsOf(schema.anyOf),
    ...objectsOf(schema.oneOf),
  ];
  return [schema, ...branches.flatMap((branch) => reachable(root, branch, seen))];
}

const acceptsNull = (root: JsonObject, schema: JsonObject): boolean =>
  reachable(root, schema).some(
    ({ type, const: constant, enum: values }) =>
      type === "null" ||
      (Array.isArray(type) && type.includes("null")) ||
      constant === null ||
      (asArray(values)?.includes(null) ?? false),
  );

const requiredOf = (schema: JsonObject): ReadonlySet<string> =>
  new Set((asArray(schema.required) ?? []).flatMap((key) => (typeof key === "string" ? [key] : [])));

const mapObject = (object: JsonObject, map: (value: JsonValue) => JsonValue): JsonObject =>
  Object.fromEntries(Object.entries(object).map(([key, value]) => [key, map(value)]));

/** Where a schema holds the schemas of an object's or an array's members, and of its branches and definitions. */
const ONE = ["items", "additionalProperties"] as const;
const LISTS = ["prefixItems", "allOf", "anyOf", "oneOf"] as const;
const MAPS = ["patternProperties", "$defs", "definitions"] as const;

function offerNull(root: JsonObject, schema: JsonObject): JsonObject {
  const next: Record<string, JsonValue> = { ...schema };
  const offer = (value: JsonValue): JsonValue => {
    const object = asObject(value);
    return object === undefined ? value : offerNull(root, object);
  };
  for (const key of ONE) {
    const object = asObject(schema[key]);
    if (object) next[key] = offerNull(root, object);
  }
  for (const key of LISTS) {
    const list = asArray(schema[key]);
    if (list) next[key] = list.map(offer);
  }
  for (const key of MAPS) {
    const map = asObject(schema[key]);
    if (map) next[key] = mapObject(map, offer);
  }
  const properties = asObject(schema.properties);
  if (properties) {
    const required = requiredOf(schema);
    next.properties = Object.fromEntries(
      Object.entries(properties).map(([key, value]) => {
        const property = asObject(value);
        if (!property) return [key, value];
        const inner = offerNull(root, property);
        if (required.has(key) || acceptsNull(root, property)) return [key, inner];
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

/**
 * Drops each `null` the model sent for an optional property that `offered` made nullable, through the same members,
 * branches and references `offerNull` follows. It drops a property's `null` when a schema of its place leaves the
 * property optional and none of them accepts `null` there. A record's value keeps its `null`.
 */
export function omitOfferedNulls(schema: JsonObject, value: unknown): unknown {
  return omitNulls(schema, [schema], value);
}

function omitNulls(root: JsonObject, at: readonly JsonObject[], value: unknown): unknown {
  const schemas = at.flatMap((schema) => reachable(root, schema));
  const list = asArray(value);
  if (list) {
    return list.map((item, index) => {
      const of = schemas.flatMap((schema) => {
        const prefix = asArray(schema.prefixItems);
        return oneObject(prefix !== undefined && index < prefix.length ? prefix[index] : schema.items);
      });
      return of.length === 0 ? item : omitNulls(root, of, item);
    });
  }
  const record = asObject(value);
  if (!record) return value;
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const declared: { readonly schema: JsonObject; readonly optional: boolean }[] = [];
    const others: JsonObject[] = [];
    for (const schema of schemas) {
      const property = asObject(asObject(schema.properties)?.[key]);
      if (property) declared.push({ schema: property, optional: !requiredOf(schema).has(key) });
      const patterns = Object.entries(asObject(schema.patternProperties) ?? {}).flatMap(([pattern, of]) =>
        matches(pattern, key) ? oneObject(of) : [],
      );
      others.push(...patterns);
      const additional = asObject(schema.additionalProperties);
      if (!property && patterns.length === 0 && additional) others.push(additional);
    }
    const offered =
      entry === null &&
      others.length === 0 &&
      declared.some(({ optional }) => optional) &&
      !declared.some(({ schema }) => acceptsNull(root, schema));
    if (offered) continue;
    const of = [...declared.map(({ schema }) => schema), ...others];
    cleaned[key] = entry === null || of.length === 0 ? entry : omitNulls(root, of, entry);
  }
  return cleaned;
}

function matches(pattern: string, key: string): boolean {
  try {
    return new RegExp(pattern, "u").test(key);
  } catch {
    return false;
  }
}
