import { isJson } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { validated } from "./schema.ts";
import type { Schema, SchemaInput, SchemaOutput } from "./schema.ts";

/** A state of a session's, which `defineState` declares and the app's tools and rules share. */
export interface StateDefinition<S extends Schema = Schema> {
  /** What the session keeps it under. Two states of one app never share a name. */
  readonly name: string;
  readonly schema: S;
  /** Its value in a session that has none yet, which `defineState` copies and freezes. */
  readonly initial: SchemaInput<S>;
}

/** Reads the states of a call's session. */
export interface StateReader {
  /**
   * The state's value, as its schema validated it, and `initial` in a session that has none. A stored value the schema
   * refuses, as one an earlier deployment wrote may be, is reported as `state_invalid` and reads as `initial`.
   */
  get<S extends Schema>(state: StateDefinition<S>): Promise<SchemaOutput<S>>;
}

/** The states of a call's session, as its tool's `execute` reads and changes them. */
export interface ToolState extends StateReader {
  /**
   * Changes the state once the call ends without an error. `change` gets the newest value then, so calls that change one
   * state at once lose nothing of each other's. It gives the new value whole, at once, and may run more than once, so it
   * must do nothing else. A call that throws, returns `isError` or is stopped changes nothing. A `change` that throws, or
   * whose value the schema refuses, ends the call with an error, which then changes nothing either. `get` reads the
   * call's own changes too.
   */
  update<S extends Schema>(state: StateDefinition<S>, change: (value: SchemaOutput<S>) => SchemaInput<S>): void;
}

export const STATE_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Declares a state that a session keeps, such as the pages its searches found. It lives as long as the session. The
 * definition holds no value of any session, so tools and the app's rules import it.
 */
export function defineState<S extends Schema>(spec: StateDefinition<S>): StateDefinition<S> {
  const { name, schema, initial } = spec;
  if (!STATE_NAME.test(name)) throw new TypeError(`State name \`${name}\` must match ${STATE_NAME}`);
  const kept = storable({ name, schema }, initial, "`initial`");
  freeze(kept);
  // SAFETY: a JSON copy of `initial`, which the schema takes.
  return Object.freeze({ name, schema, initial: kept as SchemaInput<S> });
}

/** A session's states as a runtime stores them, by name: JSON, as `initial` and each `change` gave them. */
export type StoredState = Readonly<Record<string, JsonValue>>;

/** A change a call made, which its runtime applies as the call ends. */
export interface StateUpdate {
  readonly state: StateDefinition;
  change(value: unknown): unknown;
}

/** Hears of a stored value that its state's schema refuses, with the schema's error. */
export type StateRefused = (name: string, error: string) => void;

/** `value` as JSON of its own, once it is JSON and the state's schema takes it. */
function storable({ name, schema }: Pick<StateDefinition, "name" | "schema">, value: unknown, what: string): JsonValue {
  if (!isJson(value)) throw new TypeError(`State \`${name}\`: ${what} gave a value that is not JSON`);
  const parsed = validated(schema, value);
  if (!parsed.success)
    throw new TypeError(`State \`${name}\`: ${what} gave a value its schema refuses: ${parsed.error}`);
  return copied(value);
}

// Not `structuredClone`, since a runtime may hand in a value of a document it is changing, which is a proxy.
const copied = (value: JsonValue) => JSON.parse(JSON.stringify(value)) as JsonValue;

/** Freezes `value` and all it holds. */
function freeze(value: JsonValue): void {
  if (typeof value !== "object" || value === null) return;
  Object.values(value).forEach(freeze);
  Object.freeze(value);
}

/** A state's value for a runtime: the stored one as the schema validated it, or `initial`. The caller may change it. */
export function readState(stored: StoredState | undefined, state: StateDefinition, refused?: StateRefused): unknown {
  if (stored !== undefined && Object.hasOwn(stored, state.name)) {
    const parsed = validated(state.schema, copied(stored[state.name]!));
    if (parsed.success) return parsed.data;
    refused?.(state.name, parsed.error);
  }
  // SAFETY: `defineState` checked that `initial` is JSON the schema takes.
  const initial = validated(state.schema, copied(state.initial as JsonValue));
  if (!initial.success) throw new TypeError(`State \`${state.name}\`: \`initial\` is refused: ${initial.error}`);
  return initial.data;
}

/**
 * The states a call's `updates` change, by name, with their new values to store. It throws what a `change` threw, and a
 * `TypeError` for a value that is not JSON or that the state's schema refuses.
 */
export function changedState(
  stored: StoredState | undefined,
  updates: readonly StateUpdate[],
  refused?: StateRefused,
): Record<string, JsonValue> {
  const changed: Record<string, JsonValue> = {};
  for (const { state, change } of updates) {
    const from = Object.hasOwn(changed, state.name) ? changed : stored;
    const value = change(readState(from, state, refused));
    if (value instanceof Promise) {
      // Nobody waits for it, and a rejection nobody handles ends a Node process.
      value.catch(() => undefined);
      throw new TypeError(`State \`${state.name}\`: a change returned a promise, and it must give its value at once`);
    }
    changed[state.name] = storable(state, value, "a change");
  }
  return changed;
}

/** The states of a session for its `check` or the app's `autoApprove`, as `read` gives them stored. */
export const stateReader = (
  read: () => StoredState | undefined | Promise<StoredState | undefined>,
  refused?: StateRefused,
): StateReader => ({
  // SAFETY: `readState` gives what the state's schema validated.
  get: async <S extends Schema>(state: StateDefinition<S>) =>
    readState(await read(), state, refused) as SchemaOutput<S>,
});

/** The states a call's `execute` gets, and `end`, which takes the changes it made and refuses any that come later. */
export function toolState(
  read: () => StoredState | undefined | Promise<StoredState | undefined>,
  refused?: StateRefused,
): { readonly state: ToolState; end(): readonly StateUpdate[] } {
  const updates: StateUpdate[] = [];
  let ended = false;
  return {
    state: {
      ...stateReader(async () => {
        const stored = await read();
        return updates.length === 0 ? stored : { ...stored, ...changedState(stored, updates) };
      }, refused),
      update(state, change) {
        if (ended) throw new Error(`State \`${state.name}\` cannot change: the call ended`);
        // SAFETY: a change gets the value its own state's schema validated.
        updates.push({ state, change: change as (value: unknown) => unknown });
      },
    },
    end() {
      ended = true;
      return updates;
    },
  };
}
