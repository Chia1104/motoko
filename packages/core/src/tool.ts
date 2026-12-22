import * as z from "zod";

import type { Image, ReplyAddress } from "@chia1104/motoko-wire";

import type { AgentDefinition } from "./agent.ts";
import type { JsonValue } from "./json.ts";
import { toolJsonSchema } from "./schema.ts";
import type { Schema, SchemaOutput, ToolJsonSchema } from "./schema.ts";
import type { StorageScope } from "./scope.ts";

/**
 * Whether a call that a crash or close cut off may run again. With `unsafe`, the model is told the call was
 * interrupted. Declare `safe` only for a tool whose second run cannot duplicate an effect.
 */
export type ToolReplay = "safe" | "unsafe";

/**
 * `parallel` lets a call run beside the round's other calls, as far as the runtime runs calls at once. `sequential`
 * makes the call's whole round run in call order, each call after the one before it ends. A round's order is fixed as
 * it starts.
 */
export type ToolExecutionMode = "parallel" | "sequential";

/** Where one tool call runs, which the runtime's `portsFor` resolves the call's ports from. */
export interface PortsTarget {
  /** The instance the call runs in. With one instance per caller, it is the caller. */
  readonly scope: StorageScope;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  /** Aborts when the call is stopped, because the session is aborted or the instance closes. */
  readonly signal: AbortSignal;
}

/**
 * Resolves the ports of one tool call right before it executes. That is after its approval, if it needed one, and
 * again for a call that a restart reruns. It may be async. A throw or rejection fails that call alone with a
 * `PortsUnavailableError` the model reads, and is reported as `ports_failed`.
 */
export type PortsResolver<Ports> = (target: PortsTarget) => Ports | Promise<Ports>;

/** Who approved a call that waited for a decision: an operator's `approve`, or the app's `autoApprove`. */
export type ApprovedBy = "operator" | "auto";

/** What one call's `execute` gets besides its arguments. */
export interface ToolContext<Ports = unknown> {
  /** The app's ports, which are the runtime's `ports` or what its `portsFor` resolved for this call. */
  readonly ports: Ports;
  /** Aborts when the call is stopped, because the session is aborted or the instance closes. */
  readonly signal: AbortSignal;
  /** The agent instance the call runs in. */
  readonly scope: StorageScope;
  readonly sessionId: string;
  /** The model's id for the call. It stays the same across a replay after a restart. */
  readonly toolCallId: string;
  /**
   * Who approved the call, for a call that waited for a decision: `operator` or `auto`. Absent for a call that waited
   * for none. It comes from the stored decision, so a call that runs again after a restart reads the same.
   */
  readonly approvedBy?: ApprovedBy;
  /**
   * Appends running output that clients see as `tool:update` while the call runs. Progress is committed at most every
   * 100 ms and may be lost in a crash. The result is what the model reads.
   */
  output(text: string): void;
  /** Replaces the running details that clients see as `tool:update`. The result's `details` replace them at the end. */
  update(details: JsonValue): Promise<void>;
}

/** What a call produced. `text` and `images` are what the model reads, and `details` is what clients render. */
export interface ToolResult<Details extends JsonValue = JsonValue> {
  readonly text: string;
  /**
   * Images the model reads after `text`, in order, such as a screenshot. A model that takes no images reads a
   * placeholder in their place. Clients see them only as `details` holds them.
   */
  readonly images?: readonly Image[];
  readonly details?: Details;
}

export interface ToolSpec<Ports, Params extends Schema, Details extends JsonValue> {
  readonly name: string;
  readonly description: string;
  /** The label clients show. It defaults to `name`. */
  readonly label?: string;
  /** The agent's policy decides from the tier whether a call needs approval. */
  readonly tier: string;
  /** Whether a call a crash cut off may run again. It defaults to `unsafe`. */
  readonly replay?: ToolReplay;
  readonly executionMode?: ToolExecutionMode;
  readonly parameters: Params;
  /**
   * Gets the arguments that `parameters` validated. Throwing hands the model an error result with the message. It is a
   * method, so a tool typed for its own ports still fits an agent's wider ones.
   */
  execute(args: SchemaOutput<Params>, context: ToolContext<Ports>): Promise<ToolResult<Details>>;
}

/** An app's tool, which `defineTool` returns and its own `execute` runs. */
export interface AppToolDefinition<
  // oxlint-disable-next-line typescript/no-explicit-any -- ports appear only in parameter positions, so any tool fits
  Ports = any,
  Params extends Schema = Schema,
  Details extends JsonValue = JsonValue,
> extends ToolSpec<Ports, Params, Details> {
  readonly kind: "app";
  readonly label: string;
  readonly replay: ToolReplay;
  /** The JSON Schema the runtime validates a call's arguments against, computed once. */
  readonly jsonSchema: ToolJsonSchema;
  /**
   * The runtime whose own options the tool carries, set by that runtime package's definition, such as `"pi"` for
   * motoko-pi's `definePiTool`. Any other runtime refuses an agent that has such a tool.
   */
  readonly runtime?: string;
}

export interface DelegateSpec<Ports> {
  readonly name: string;
  /** What the model reads to decide when to hand a task to the sub-agent. */
  readonly description: string;
  /** The label clients show. It defaults to `name`. */
  readonly label?: string;
  /** The agent's policy decides from the tier whether a call needs approval, as for any tool. */
  readonly tier: string;
  readonly executionMode?: ToolExecutionMode;
  /** The sub-agent the call runs in a child session. */
  readonly agent: AgentDefinition<Ports>;
}

const delegateParameters = z.object({
  task: z.string().describe("The task, complete in itself: the sub-agent sees nothing else of this conversation."),
});

/** A delegate. Its call runs its sub-agent in a child session and returns the sub-agent's answer. */
// oxlint-disable-next-line typescript/no-explicit-any -- any delegate fits, whatever its sub-agent's ports
export interface DelegateDefinition<Ports = any> {
  readonly kind: "delegate";
  readonly name: string;
  readonly description: string;
  readonly label: string;
  readonly tier: string;
  readonly executionMode?: ToolExecutionMode;
  /** A rerun after a crash finds the child and the submission the first run made. */
  readonly replay: "safe";
  readonly parameters: typeof delegateParameters;
  readonly jsonSchema: ToolJsonSchema;
  readonly agent: AgentDefinition<Ports>;
}

/** What a deferred call's `start` and `cancel` get besides its arguments. */
export interface DeferredContext<Ports = unknown> {
  /** The app's ports, which are the runtime's `ports` or what its `portsFor` resolved for this call. */
  readonly ports: Ports;
  /** Aborts when this run of the call is stopped, because the session is aborted or the instance closes. */
  readonly signal: AbortSignal;
  /** The agent instance the call runs in. */
  readonly scope: StorageScope;
  readonly sessionId: string;
  readonly toolCallId: string;
  /**
   * The call's idempotency key for the work it starts. It is the same in every run of `start` and unique across
   * instances and calls, also for a later round's call that the model gave an earlier call's id. `start` may run again
   * after a crash, so the work it starts must be idempotent by this key, as `submit` is by `requestId`.
   */
  readonly requestId: string;
  /** Where the work's answer goes. An ask hands it to the asked instance as `submit`'s `replyTo`. */
  readonly replyTo: ReplyAddress;
}

export interface DeferredSpec<Ports, Params extends Schema> {
  readonly name: string;
  readonly description: string;
  /** The label clients show. It defaults to `name`. */
  readonly label?: string;
  /** The agent's policy decides from the tier whether a call needs approval, as for any tool. */
  readonly tier: string;
  readonly executionMode?: ToolExecutionMode;
  readonly parameters: Params;
  /** How long a call waits for its reply, in ms, before it ends with an error result. It defaults to 24 hours. */
  readonly timeoutMs?: number;
  /**
   * Starts the work elsewhere and hands it `context.replyTo`. The call then parks until a reply reaches that address.
   * It runs once the call passed its gate, and may run again after a crash before the park. A throw ends the call with
   * an error result the model reads. It is a method, so a tool typed for its own ports still fits an agent's wider
   * ones.
   */
  start(args: SchemaOutput<Params>, context: DeferredContext<Ports>): Promise<void>;
  /** Runs when the call is stopped while it waits, so the work it started may stop too. It may run more than once. */
  cancel?(args: SchemaOutput<Params>, context: DeferredContext<Ports>): Promise<void>;
}

/** A deferred tool. Its call starts work elsewhere and returns the reply that work sends back. */
export interface DeferredDefinition<
  // oxlint-disable-next-line typescript/no-explicit-any -- any deferred tool fits, whatever its ports
  Ports = any,
  Params extends Schema = Schema,
> extends DeferredSpec<Ports, Params> {
  readonly kind: "deferred";
  readonly label: string;
  /** A rerun after a crash starts the same work again, by the same `requestId`. */
  readonly replay: "safe";
  readonly timeoutMs: number;
  readonly jsonSchema: ToolJsonSchema;
}

/** A tool of an agent, by `kind`: an app's tool, a delegate, or a deferred tool. The runtime runs the last two. */
export type ToolDefinition<
  // oxlint-disable-next-line typescript/no-explicit-any -- any tool fits, whatever its ports
  Ports = any,
  Params extends Schema = Schema,
  Details extends JsonValue = JsonValue,
> = AppToolDefinition<Ports, Params, Details> | DelegateDefinition<Ports> | DeferredDefinition<Ports, Params>;

const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

function checkTool(spec: { readonly name: string; readonly tier: string }) {
  if (!TOOL_NAME.test(spec.name)) {
    throw new TypeError(`Tool name \`${spec.name}\` must match ${TOOL_NAME}`);
  }
  if (spec.tier.length === 0) throw new TypeError(`Tool \`${spec.name}\` needs a tier`);
}

/**
 * Declares a tool. The definition holds no ports, so a client or a capability listing can import it. The runtime binds
 * it to the instance's ports when it runs.
 */
export function defineTool<Ports = unknown, Params extends Schema = Schema, Details extends JsonValue = JsonValue>(
  spec: ToolSpec<Ports, Params, Details>,
): AppToolDefinition<Ports, Params, Details> {
  checkTool(spec);
  return Object.freeze({
    ...spec,
    kind: "app",
    label: spec.label ?? spec.name,
    replay: spec.replay ?? "unsafe",
    jsonSchema: toolJsonSchema(`Tool \`${spec.name}\`'s parameters`, spec.parameters),
  });
}

const delegateJsonSchema = toolJsonSchema("A delegate's parameters", delegateParameters);

/**
 * Declares a delegate, a tool whose call runs `agent` in a child session of the caller's session with the task the
 * model writes, and returns its answer. The sub-agent's definition is complete before the delegate is, so delegates
 * never loop.
 */
export function defineDelegate<Ports = unknown>(spec: DelegateSpec<Ports>): DelegateDefinition<Ports> {
  checkTool(spec);
  return Object.freeze({
    kind: "delegate",
    name: spec.name,
    description: spec.description,
    label: spec.label ?? spec.name,
    tier: spec.tier,
    ...(spec.executionMode !== undefined && { executionMode: spec.executionMode }),
    replay: "safe",
    parameters: delegateParameters,
    jsonSchema: delegateJsonSchema,
    agent: spec.agent,
  });
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Declares a deferred tool, a tool whose call runs `start` and then parks. `start` starts work elsewhere with a reply
 * address. The parked call holds no process until a reply reaches that address or `timeoutMs` passes. Its result is the
 * reply.
 */
export function defineDeferredTool<Ports = unknown, Params extends Schema = Schema>(
  spec: DeferredSpec<Ports, Params>,
): DeferredDefinition<Ports, Params> {
  checkTool(spec);
  const timeoutMs = spec.timeoutMs ?? DAY;
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    throw new TypeError(`Tool \`${spec.name}\`'s \`timeoutMs\` must be a positive number of milliseconds`);
  }
  return Object.freeze({
    ...spec,
    kind: "deferred",
    label: spec.label ?? spec.name,
    replay: "safe",
    timeoutMs,
    jsonSchema: toolJsonSchema(`Tool \`${spec.name}\`'s parameters`, spec.parameters),
  });
}
