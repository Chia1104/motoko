import type { ToolNamespace } from "@earendil-works/pi-durable";

import { defineTool, JSON_SCHEMA_TARGET } from "@chia1104/motoko-core";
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

/** How much of a call's output the model reads, as pi-durable's `outputLimits`. */
export interface PiOutputLimits {
  readonly maxBytes?: number;
  readonly maxLines?: number;
  /** Which end of a longer output the model reads. */
  readonly retain?: "head" | "tail";
}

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
  readonly outputLimits?: PiOutputLimits;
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
    /** As a `defineTool` tool's `check`, whose result is one `execute` could return. */
    check?(
      args: SchemaOutput<Params>,
      context: CheckContext<Ports>,
    ): Promise<PiToolResult<Details, Output> | undefined>;
  };

/** A pi tool's pi-durable options, by the names pi-durable's `ToolRegistration` gives them. */
export interface PiToolOptions {
  readonly deferred?: true;
  readonly callers?: readonly PiToolCaller[];
  readonly namespace?: ToolNamespace;
  readonly outputLimits?: PiOutputLimits;
  readonly structuredOutputSchema?: JsonObject;
}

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
  },
): AppToolDefinition & Pick<PiToolDefinition, "runtime" | "pi"> {
  const { lazy, callers, namespace, outputLimits, structuredOutput, ...rest } = spec;
  if (callers !== undefined && (callers.length === 0 || callers.some((caller) => !CALLERS.includes(caller)))) {
    throw new TypeError(`Tool \`${spec.name}\`'s \`callers\` must name "model", "tools" or both`);
  }
  if (structuredOutput !== undefined && callers?.includes("tools") !== true) {
    throw new TypeError(`Tool \`${spec.name}\` has a \`structuredOutput\`, so its \`callers\` must name "tools"`);
  }
  const tool = defineTool(rest);
  const pi: PiToolOptions = {
    ...(lazy === true && { deferred: true }),
    ...(callers !== undefined && { callers: Object.freeze([...new Set(callers)]) }),
    ...(namespace !== undefined && { namespace }),
    ...(outputLimits !== undefined && { outputLimits }),
    ...(structuredOutput !== undefined && { structuredOutputSchema: outputSchema(spec.name, structuredOutput) }),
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
