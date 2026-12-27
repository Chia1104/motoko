/** A JSON value, such as a tool's `details` or a session's `metadata`. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = Record<string, JsonValue>;

/**
 * Whether `value` is JSON as `JSON.parse` gives it: finite numbers, and plain arrays and objects of JSON, no array with a
 * hole and no value `within` itself.
 */
export function isJson(value: unknown, within: readonly unknown[] = []): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || within.includes(value)) return false;
  const inside = [...within, value];
  if (Array.isArray(value)) return Array.from(value).every((item) => isJson(item, inside));
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) && Object.values(value).every((item) => isJson(item, inside))
  );
}

/** Whether `value` is a JSON object as `JSON.parse` gives one. */
export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) && isJson(value);
