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

/** Schemas that all apply to one value. */
type Way = readonly JsonObject[];

const product = (ways: readonly Way[], more: readonly Way[]): Way[] =>
  ways.flatMap((way) => more.map((other) => [...way, ...other]));

/**
 * The ways a value may satisfy `schema`, each the schemas that then all apply: `schema`, what its `$ref` and `allOf`
 * add to it, and one branch of each of its `anyOf` and `oneOf`.
 */
function waysOf(root: JsonObject, schema: JsonObject, path: ReadonlySet<JsonObject> = new Set()): Way[] {
  if (path.has(schema)) return [[]];
  const inner = new Set(path).add(schema);
  const ref = typeof schema.$ref === "string" ? resolve(root, schema.$ref) : undefined;
  let ways: Way[] = [[schema]];
  for (const part of [...oneObject(ref), ...objectsOf(schema.allOf)]) ways = product(ways, waysOf(root, part, inner));
  for (const branches of [objectsOf(schema.anyOf), objectsOf(schema.oneOf)]) {
    if (branches.length === 0) continue;
    ways = product(
      ways,
      branches.flatMap((branch) => waysOf(root, branch, inner)),
    );
  }
  return ways;
}

/** The ways a value may satisfy every one of `schemas` at once. */
const waysOfAll = (root: JsonObject, schemas: readonly JsonObject[]): Way[] =>
  schemas.reduce<Way[]>((ways, schema) => product(ways, waysOf(root, schema)), [[]]);

const namesNull = ({ type, const: constant, enum: values }: JsonObject): boolean =>
  type === "null" ||
  (Array.isArray(type) && type.includes("null")) ||
  constant === null ||
  (asArray(values)?.includes(null) ?? false);

/** A schema that names no type, constant or values constrains `null` no more than it constrains an object. */
const untyped = (schema: JsonObject): boolean =>
  schema.type === undefined && !("const" in schema) && schema.enum === undefined;

/** Whether `null` satisfies every one of `schemas`, by a way in which one of them names it and none refuses it. */
const acceptsNull = (root: JsonObject, schemas: readonly JsonObject[]): boolean =>
  waysOfAll(root, schemas).some(
    (way) => way.some(namesNull) && way.every((schema) => namesNull(schema) || untyped(schema)),
  );

const requiredOf = (schema: JsonObject): ReadonlySet<string> =>
  new Set((asArray(schema.required) ?? []).flatMap((key) => (typeof key === "string" ? [key] : [])));

/** `schema` and every schema its `$ref` and `allOf` add to it, which apply wherever it does. */
function conjunctsOf(root: JsonObject, schema: JsonObject, seen = new Set<JsonObject>()): JsonObject[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const ref = typeof schema.$ref === "string" ? resolve(root, schema.$ref) : undefined;
  return [schema, ...[...oneObject(ref), ...objectsOf(schema.allOf)].flatMap((part) => conjunctsOf(root, part, seen))];
}

const mapValues = (object: JsonObject, map: (value: JsonValue, key: string) => JsonValue): JsonObject =>
  Object.fromEntries(Object.entries(object).map(([key, value]) => [key, map(value, key)]));

/**
 * `schema` with each optional property made nullable, at every depth. A property is optional when no schema that
 * applies beside it requires it: `required` holds what the schemas around it, which `allOf` and `anyOf` nest it in,
 * require. A definition a `$ref` points to is offered on its own, as every place that points to it shares it.
 */
function offerNull(root: JsonObject, schema: JsonObject, around: ReadonlySet<string> = new Set()): JsonObject {
  const required = new Set([...around, ...conjunctsOf(root, schema).flatMap((part) => [...requiredOf(part)])]);
  const next: Record<string, JsonValue> = { ...schema };
  const at = (value: JsonValue, inherited?: ReadonlySet<string>): JsonValue => {
    const object = asObject(value);
    return object === undefined ? value : offerNull(root, object, inherited);
  };
  for (const key of ["items", "additionalProperties"] as const) {
    if (schema[key] !== undefined) next[key] = at(schema[key]);
  }
  const prefix = asArray(schema.prefixItems);
  if (prefix) next.prefixItems = prefix.map((item) => at(item));
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = asArray(schema[key]);
    if (branches) next[key] = branches.map((branch) => at(branch, required));
  }
  for (const key of ["patternProperties", "$defs", "definitions"] as const) {
    const map = asObject(schema[key]);
    if (map) next[key] = mapValues(map, (value) => at(value));
  }
  const properties = asObject(schema.properties);
  if (properties) {
    next.properties = mapValues(properties, (value, key) => {
      const property = asObject(value);
      if (!property) return value;
      const inner = offerNull(root, property);
      if (required.has(key) || acceptsNull(root, [property])) return inner;
      const { description, default: fallback, ...rest } = inner;
      return {
        anyOf: [rest, { type: "null" }],
        ...(description !== undefined && { description }),
        ...(fallback !== undefined && { default: fallback }),
      };
    });
  }
  return next;
}

/**
 * Drops each `null` the model sent for an optional property that `offered` made nullable, through the same members,
 * branches and references `offerNull` follows. The value may take any way through the schema's branches. A property's
 * `null` is dropped when a way leaves the property optional and refuses `null`, and no way accepts `null` there or
 * reads the property as a record's value.
 */
export function omitOfferedNulls(schema: JsonObject, value: unknown): unknown {
  return omitNulls(schema, waysOf(schema, schema), value);
}

/** What one way says of a property: its schemas, any a record's value takes, and whether a schema requires it. */
interface Member {
  readonly declared: readonly JsonObject[];
  readonly records: readonly JsonObject[];
  readonly required: boolean;
}

function memberOf(way: Way, key: string): Member {
  const declared: JsonObject[] = [];
  const records: JsonObject[] = [];
  let required = false;
  for (const schema of way) {
    if (requiredOf(schema).has(key)) required = true;
    const property = asObject(asObject(schema.properties)?.[key]);
    if (property) declared.push(property);
    const patterns = Object.entries(asObject(schema.patternProperties) ?? {}).flatMap(([pattern, of]) =>
      matches(pattern, key) ? oneObject(of) : [],
    );
    records.push(...patterns);
    const additional = asObject(schema.additionalProperties);
    if (!property && patterns.length === 0 && additional) records.push(additional);
  }
  return { declared, records, required };
}

function dropsNull(root: JsonObject, members: readonly Member[]): boolean {
  let optional = false;
  for (const { declared, records, required } of members) {
    if (records.length > 0) return false;
    if (declared.length === 0) continue;
    if (acceptsNull(root, declared)) return false;
    if (!required) optional = true;
  }
  return optional;
}

function omitNulls(root: JsonObject, ways: readonly Way[], value: unknown): unknown {
  const list = asArray(value);
  if (list) {
    return list.map((item, index) => {
      const of = ways.flatMap((way) =>
        waysOfAll(
          root,
          way.flatMap((schema) => {
            const prefix = asArray(schema.prefixItems);
            return oneObject(prefix !== undefined && index < prefix.length ? prefix[index] : schema.items);
          }),
        ),
      );
      return omitNulls(root, of, item);
    });
  }
  const record = asObject(value);
  if (!record) return value;
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const members = ways.map((way) => memberOf(way, key));
    if (entry === null && dropsNull(root, members)) continue;
    cleaned[key] =
      entry === null
        ? entry
        : omitNulls(
            root,
            members.flatMap(({ declared, records }) => waysOfAll(root, [...declared, ...records])),
            entry,
          );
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
