import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec";

import type { JsonObject, JsonValue } from "./json.ts";

/**
 * A schema of any library that implements both Standard Schema, which validates a value, and Standard JSON Schema,
 * which gives the JSON Schema the model is offered, such as zod. Its validation must be synchronous.
 */
export interface Schema<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1.Props<Input, Output> & StandardJSONSchemaV1.Props<Input, Output>;
}

/** The type of a value `S` takes. */
export type SchemaInput<S extends Schema> = StandardSchemaV1.InferInput<S>;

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

/** `subject` is what a refusal calls the schema, such as a tool's parameters or an agent's output. */
export function toolJsonSchema(subject: string, parameters: Schema): ToolJsonSchema {
  // A schema that plain JavaScript or a cast handed over may lack what its type names.
  const converter: Partial<StandardJSONSchemaV1.Converter> | undefined = parameters["~standard"].jsonSchema;
  if (typeof converter?.input !== "function") {
    throw new TypeError(`${subject} must implement Standard JSON Schema, as \`~standard.jsonSchema\``);
  }
  const json = asObject(converter.input({ target: JSON_SCHEMA_TARGET }));
  if (json?.type !== "object") throw new TypeError(`${subject} must be an object schema`);
  const { $schema: _dialect, ...schema } = json;
  return { schema, offered: offerNull(schema, schema) };
}

/**
 * What a schema reads when its validation returns a promise. A schema that validates synchronously may still return
 * one: zod's does when a check or a transform throws, and the promise then rejects with what was thrown.
 */
export const ASYNC_SCHEMA =
  "The schema's validation returned a promise, and Motoko takes only what a schema validates synchronously. Either the schema validates asynchronously, or one of its checks or transforms threw";

/**
 * `value` as `schema` validated it: the schema's output, or its issues as the error the model reads, a line each. A
 * validation that throws fails the value with the thrown message, and one that returns a promise fails it with
 * `ASYNC_SCHEMA`, since every runtime validates synchronously.
 */
export function validated<S extends Schema>(
  schema: S,
  value: unknown,
): { readonly success: true; readonly data: SchemaOutput<S> } | { readonly success: false; readonly error: string } {
  let result: StandardSchemaV1.Result<unknown> | Promise<StandardSchemaV1.Result<unknown>>;
  try {
    result = schema["~standard"].validate(value);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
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

/** What `object` itself holds at `key`, so a key such as `__proto__` reads nothing it inherits. */
const own = (object: JsonObject | undefined, key: string): JsonValue | undefined =>
  object !== undefined && Object.hasOwn(object, key) ? object[key] : undefined;

const unescaped = (part: string): string => part.replaceAll("~1", "/").replaceAll("~0", "~");

function percentDecoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * The schema a `$ref` within the document points to, by its JSON Pointer. A part names a key as it is written, which
 * is how zod writes one, or else percent-encoded, which is how RFC 6901 writes a pointer in a fragment.
 */
function resolve(root: JsonObject, ref: string): JsonObject | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let at: JsonObject | undefined = root;
  for (const part of ref.slice(2).split("/")) {
    at = asObject(own(at, unescaped(part)) ?? own(at, unescaped(percentDecoded(part))));
  }
  return at;
}

/** Schemas that all apply to one value. */
type Way = readonly JsonObject[];

const schemaIds = new WeakMap<JsonObject, number>();
let schemaCount = 0;

/** A number for `schema` that no other schema has, by which ways compare. */
function idOf(schema: JsonObject): number {
  let id = schemaIds.get(schema);
  if (id === undefined) {
    id = schemaCount++;
    schemaIds.set(schema, id);
  }
  return id;
}

/**
 * Each way once, holding each of its schemas once. The ways of a place are then as many as its schema's branches
 * combine into, however many ways the places around it had, so a value's depth never multiplies them.
 */
function distinct(ways: readonly Way[]): Way[] {
  const known = new Map<string, Way>();
  for (const way of ways) {
    const schemas = [...new Set(way)];
    const key = schemas
      .map(idOf)
      .sort((a, b) => a - b)
      .join(" ");
    if (!known.has(key)) known.set(key, schemas);
  }
  return [...known.values()];
}

const product = (ways: readonly Way[], more: readonly Way[]): Way[] =>
  distinct(ways.flatMap((way) => more.map((other) => [...way, ...other])));

/** `schema`'s ways within `path`, the schemas it is reached through, which a schema that recurs adds nothing to. */
function expand(root: JsonObject, schema: JsonObject, path: ReadonlySet<JsonObject>): Way[] {
  if (path.has(schema)) return [[]];
  const inner = new Set(path).add(schema);
  const ref = typeof schema.$ref === "string" ? resolve(root, schema.$ref) : undefined;
  let ways: Way[] = [[schema]];
  for (const part of [...oneObject(ref), ...objectsOf(schema.allOf)]) ways = product(ways, expand(root, part, inner));
  for (const branches of [objectsOf(schema.anyOf), objectsOf(schema.oneOf)]) {
    if (branches.length === 0) continue;
    ways = product(
      ways,
      branches.flatMap((branch) => expand(root, branch, inner)),
    );
  }
  return ways;
}

/** The ways of each schema of a document, by the document, which a tool keeps for as long as it is defined. */
const knownWays = new WeakMap<JsonObject, WeakMap<JsonObject, Way[]>>();

/**
 * The ways a value may satisfy `schema`, each the schemas that then all apply: `schema`, what its `$ref` and `allOf`
 * add to it, and one branch of each of its `anyOf` and `oneOf`. They are worked out once for a schema.
 */
function waysOf(root: JsonObject, schema: JsonObject): Way[] {
  let known = knownWays.get(root);
  if (known === undefined) knownWays.set(root, (known = new WeakMap()));
  let ways = known.get(schema);
  if (ways === undefined) known.set(schema, (ways = expand(root, schema, new Set())));
  return ways;
}

/** The ways a value may satisfy every one of `schemas` at once. */
const waysOfAll = (root: JsonObject, schemas: readonly JsonObject[]): Way[] =>
  schemas.reduce<Way[]>((ways, schema) => product(ways, waysOf(root, schema)), [[]]);

/** The keywords this module reads off a schema, but `$ref`. */
const READ = [
  "type",
  "const",
  "enum",
  "required",
  "properties",
  "patternProperties",
  "additionalProperties",
  "prefixItems",
  "items",
  "allOf",
  "anyOf",
  "oneOf",
] as const;

/** The schema `schema` stands for: the one its `$ref` points to, while it holds nothing else that is read here. */
function standsFor(root: JsonObject, schema: JsonObject, seen = new Set<JsonObject>()): JsonObject {
  if (typeof schema.$ref !== "string" || seen.has(schema) || READ.some((key) => key in schema)) return schema;
  const target = resolve(root, schema.$ref);
  return target === undefined ? schema : standsFor(root, target, seen.add(schema));
}

/**
 * The ways a value may take that satisfies every schema of one of `alternatives`. Alternatives that stand for the same
 * schemas count once, so many places that point to one definition add its ways once.
 */
const waysOfAny = (root: JsonObject, alternatives: readonly Way[]): Way[] =>
  distinct(
    distinct(alternatives.map((schemas) => schemas.map((schema) => standsFor(root, schema)))).flatMap((schemas) =>
      waysOfAll(root, schemas),
    ),
  );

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
 * branches and references `offerNull` follows. An object takes the ways through the schema's branches that its
 * properties leave open. A property's `null` is dropped when such a way leaves the property optional and refuses
 * `null`, and none accepts `null` there or reads the property as a record's value. Everything else stays as it is.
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
    if (asArray(schema.required)?.includes(key)) required = true;
    const property = asObject(own(asObject(schema.properties), key));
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

const refuses = (schema: JsonObject, entry: JsonValue): boolean =>
  ("const" in schema && schema.const !== entry) || (Array.isArray(schema.enum) && !schema.enum.includes(entry));

/**
 * Whether `record` may take `way`: no property of it holds a string, number or boolean that the way's `const` or
 * `enum` for the property refuses. So the discriminator of a discriminated union leaves one branch open.
 */
const takes = (root: JsonObject, way: Way, record: JsonObject): boolean =>
  way.every((schema) =>
    Object.entries(asObject(schema.properties) ?? {}).every(([key, value]) => {
      const entry = own(record, key);
      const property = asObject(value);
      if (!property || entry === undefined || entry === null || typeof entry === "object") return true;
      return conjunctsOf(root, property).every((part) => !refuses(part, entry));
    }),
  );

/** The ways the item at `index` may take, of an array that may take `ways`. */
const itemWays = (root: JsonObject, ways: readonly Way[], index: number): Way[] =>
  waysOfAny(
    root,
    ways.map((way) =>
      way.flatMap((schema) => {
        const prefix = asArray(schema.prefixItems);
        return oneObject(prefix !== undefined && index < prefix.length ? prefix[index] : schema.items);
      }),
    ),
  );

function omitNulls(root: JsonObject, ways: readonly Way[], value: unknown): unknown {
  // No schema says anything of what lies below, so nothing there is dropped.
  if (ways.every((way) => way.length === 0)) return value;
  const list = asArray(value);
  if (list) {
    // Every item past the longest `prefixItems` takes the same ways.
    const prefixed = Math.max(
      0,
      ...ways.flatMap((way) => way.map((schema) => asArray(schema.prefixItems)?.length ?? 0)),
    );
    let rest: Way[] | undefined;
    return list.map((item, index) =>
      omitNulls(root, index < prefixed ? itemWays(root, ways, index) : (rest ??= itemWays(root, ways, index)), item),
    );
  }
  const record = asObject(value);
  if (!record) return value;
  // An object that no way may take is read by every way, and the schema then refuses it.
  const open = ways.filter((way) => takes(root, way, record));
  const taken = open.length > 0 ? open : ways;
  // `Object.fromEntries` defines each key, so `__proto__` stays a key as it is in the parsed JSON.
  return Object.fromEntries(
    Object.entries(record).flatMap(([key, entry]): [string, unknown][] => {
      const members = taken.map((way) => memberOf(way, key));
      if (entry === null) return dropsNull(root, members) ? [] : [[key, entry]];
      const below = waysOfAny(
        root,
        members.map(({ declared, records }) => [...declared, ...records]),
      );
      return [[key, omitNulls(root, below, entry)]];
    }),
  );
}

function matches(pattern: string, key: string): boolean {
  try {
    return new RegExp(pattern, "u").test(key);
  } catch {
    return false;
  }
}
