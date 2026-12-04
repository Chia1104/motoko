/** A JSON value, such as a tool's `details` or a session's `metadata`. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

// A type alias, not an interface: only an alias has the implicit index signature a JSON object needs.
// oxlint-disable-next-line typescript/consistent-type-definitions
export type JsonObject = Record<string, JsonValue>;
