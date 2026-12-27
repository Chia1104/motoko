import type { ToolNamespace, ToolRegistration } from "@earendil-works/pi-durable";

import { defineTool, JSON_SCHEMA_TARGET, validated } from "@chia1104/motoko-core";
import type {
  AppToolDefinition,
  CheckContext,
  JsonObject,
  JsonValue,
  Schema,
  SchemaOutput,
  ToolContext,
  ToolDefinition,
  ToolResult,
  ToolSpec,
} from "@chia1104/motoko-core";

/**
 * What a pi tool's call produced: a `defineTool` tool's result, and with a `structuredOutput` schema the output of it
 * that a program that called the tool gets, such as a code mode script, and pi-durable checks against the schema.
 * Every call of a tool with a schema returns such output, but one that failed with `isError`, which may leave it out,
 * and no call of a tool without one does. `Output` is the
 * schema, `undefined` for none, or both for a tool of either kind.
 */
export type PiToolResult<Details extends JsonValue, Output extends Schema | undefined> = ToolResult<Details> &
  (undefined extends Output
    ? [Output] extends [undefined]
      ? { readonly structuredOutput?: never }
      : { readonly structuredOutput?: unknown }
    : | { readonly structuredOutput: Defined<SchemaOutput<NonNullable<Output>>> }
      | { readonly isError: true; readonly structuredOutput?: never });

/** What a call that ended without an error produced, as the tool's `subject` reads it. */
export interface PiToolOutcome<Details extends JsonValue, Output extends Schema | undefined> {
  /**
   * The result's `details`, or for a result without them the last ones the call gave `update`, whose shape this type
   * does not check.
   */
  readonly details: Details | undefined;
  /** What a script gets of the call: output of the tool's schema, or for a tool without one, what it returned as text. */
  readonly structuredOutput: ([Output] extends [Schema] ? SchemaOutput<Output> : JsonValue) | undefined;
}

/** Any value of `T` but `undefined`, which pi-durable reads as no output, also of a schema of any value. */
// oxlint-disable-next-line typescript/no-empty-object-type -- `{}` is every value but `null` and `undefined`
type Defined<T> = T & ({} | null);

/** Who may call a pi tool: the model, or other tools through pi-durable's `executeTool()`, such as a code mode script. */
export type PiToolCaller = "model" | "tools";

/** What every pi tool's spec holds: a `defineTool` tool's, but its `check` and `execute`, and pi-durable's own options. */
export interface PiToolBase<Ports, Params extends Schema, Details extends JsonValue> extends Omit<
  ToolSpec<Ports, Params, Details>,
  "check" | "execute"
> {
  /**
   * Offered to the model only once a tool such as pi-durable's `tool_search` loads it, as pi-durable's `deferred`.
   * Other tools its `callers` let in may call it any time. It has nothing to do with a deferred tool
   * (`defineDeferredTool`), whose call waits for a reply.
   */
  readonly lazy?: boolean;
  /** Who may call it. By default only the model may, as for a `defineTool` tool. */
  readonly callers?: readonly PiToolCaller[];
  /** Its code mode namespace, in place of its agent's. */
  readonly namespace?: ToolNamespace;
  /** How much of a call's output the model reads, and with `retain`, which end of a longer one. */
  readonly outputLimits?: ToolRegistration["outputLimits"];
}

/**
 * What `definePiTool` takes. `Output` is the schema of the tool's `structuredOutput`, which the spec then holds, or
 * `undefined` for a tool without one.
 */
export type PiToolSpec<
  Ports,
  Params extends Schema,
  Details extends JsonValue,
  Output extends Schema | undefined,
> = PiToolBase<Ports, Params, Details> &
  ([Output] extends [Schema]
    ? {
        /**
         * The schema of the `structuredOutput` that every call that succeeds returns, for programs that call it, so the
         * tool's `callers` name `"tools"`.
         */
        readonly structuredOutput: Output;
      }
    : { readonly structuredOutput?: undefined }) & {
    /**
     * As a `defineTool` tool's `execute`, and with a `structuredOutput` schema it returns `structuredOutput` too, unless
     * the call failed with `isError`.
     */
    execute(args: SchemaOutput<Params>, context: ToolContext<Ports>): Promise<PiToolResult<Details, Output>>;
    /**
     * What a program's call of the tool acts on, such as `{ path }`, for a UI that lists the calls a script made. Code
     * mode keeps it in the call's row of `details.calls`. It reads the arguments as `execute` does, and for a call that
     * ended without an error its `outcome`, which may name what the call made. It must be pure and fast. pi-durable
     * drops one longer than 1,024 characters of JSON, and one that threw, and reports it. A call whose arguments the
     * tool's schema refuses has the subject `{}`, without asking this.
     */
    subject?(args: SchemaOutput<Params>, outcome?: PiToolOutcome<Details, Output>): JsonObject;
    /** As a `defineTool` tool's `check`, whose result is one `execute` could return. */
    check?(
      args: SchemaOutput<Params>,
      context: CheckContext<Ports>,
    ): Promise<PiToolResult<Details, Output> | undefined>;
  };

/** A pi tool's pi-durable options, by the names pi-durable's `ToolRegistration` gives them. */
export type PiToolOptions = Pick<
  ToolRegistration,
  "deferred" | "callers" | "namespace" | "outputLimits" | "structuredOutputSchema" | "subject"
>;

/** A tool that `definePiTool` returns: an app's tool with pi-durable's own options, which only motoko-pi runs. */
export interface PiToolDefinition<
  // oxlint-disable-next-line typescript/no-explicit-any -- ports appear only in parameter positions, so any tool fits
  Ports = any,
  Params extends Schema = Schema,
  Details extends JsonValue = JsonValue,
  Output extends Schema | undefined = Schema | undefined,
> extends AppToolDefinition<Ports, Params, Details> {
  readonly runtime: "pi";
  readonly pi: PiToolOptions;
  execute(args: SchemaOutput<Params>, context: ToolContext<Ports>): Promise<PiToolResult<Details, Output>>;
}

const CALLERS: readonly PiToolCaller[] = ["model", "tools"];

/**
 * Declares an app's tool with pi-durable's own options: loaded on demand, kept for other tools, in a code mode
 * namespace of its own, with limits on what the model reads of its output, or with output for programs. It is a
 * `defineTool` tool otherwise, and holds no ports either, so a client may import it. Only motoko-pi runs it: another
 * runtime refuses an agent that has one.
 *
 * A tool has a `structuredOutput` schema or none, never one that may be either, so its `execute` is typed to return
 * output of the schema from every call, or none.
 */
// No defaults: a call that names `Ports` alone infers no schema, so it takes the overload without one.
export function definePiTool<Ports, Params extends Schema, Details extends JsonValue, Output extends Schema>(
  spec: PiToolSpec<Ports, Params, Details, Output>,
): PiToolDefinition<Ports, Params, Details, Output>;
export function definePiTool<Ports = unknown, Params extends Schema = Schema, Details extends JsonValue = JsonValue>(
  spec: PiToolSpec<Ports, Params, Details, undefined>,
): PiToolDefinition<Ports, Params, Details, undefined>;
export function definePiTool(
  spec: PiToolBase<unknown, Schema, JsonValue> & {
    readonly structuredOutput?: Schema | undefined;
    execute(args: unknown, context: ToolContext<unknown>): Promise<ToolResult>;
    check?(args: unknown, context: CheckContext<unknown>): Promise<ToolResult | undefined>;
    subject?(args: unknown, outcome?: PiToolOutcome<JsonValue, undefined>): JsonObject;
  },
): AppToolDefinition & Pick<PiToolDefinition, "runtime" | "pi"> {
  const { lazy, callers, namespace, outputLimits, structuredOutput, subject, ...rest } = spec;
  if (callers !== undefined && (callers.length === 0 || callers.some((caller) => !CALLERS.includes(caller)))) {
    throw new TypeError(`Tool \`${spec.name}\`'s \`callers\` must name "model", "tools" or both`);
  }
  if (structuredOutput !== undefined && callers?.includes("tools") !== true) {
    throw new TypeError(`Tool \`${spec.name}\` has a \`structuredOutput\`, so its \`callers\` must name "tools"`);
  }
  if (subject !== undefined && callers?.includes("tools") !== true) {
    throw new TypeError(`Tool \`${spec.name}\` has a \`subject\`, so its \`callers\` must name "tools"`);
  }
  const tool = defineTool(rest);
  const pi: PiToolOptions = {
    ...(lazy === true && { deferred: true }),
    ...(callers !== undefined && { callers: Object.freeze([...new Set(callers)]) }),
    ...(namespace !== undefined && { namespace }),
    ...(outputLimits !== undefined && { outputLimits }),
    ...(structuredOutput !== undefined && { structuredOutputSchema: outputSchema(spec.name, structuredOutput) }),
    ...(subject !== undefined && {
      subject(args: unknown, outcome?: PiToolOutcome<JsonValue, undefined>) {
        // pi-durable gives the arguments as the call recorded them, before the schema parsed them.
        const parsed = validated(spec.parameters, args);
        // `execute` refused them too, so the call failed already, and a throw here would report the tool as broken.
        return parsed.success ? subject(parsed.data, outcome) : {};
      },
    }),
  };
  return Object.freeze({ ...tool, execute: spec.execute, runtime: "pi" as const, pi: Object.freeze(pi) });
}

/** Whether an agent's tool is one that `definePiTool` declared. */
export const isPiTool = (tool: ToolDefinition): tool is PiToolDefinition =>
  tool.kind === "app" && tool.runtime === "pi";

function outputSchema(name: string, schema: Schema): JsonObject {
  const json: unknown = schema["~standard"].jsonSchema.output({ target: JSON_SCHEMA_TARGET });
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new TypeError(`Tool \`${name}\`'s \`structuredOutput\` must be a schema of JSON`);
  }
  const { $schema: _dialect, ...rest } = json as JsonObject;
  return rest;
}
