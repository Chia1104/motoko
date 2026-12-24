import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import * as z from "zod";

import type { Image, ReplyAddress } from "@chia1104/motoko-wire";

import type { AgentDefinition, ModelRef } from "./agent.ts";
import { isJson } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { toolJsonSchema } from "./schema.ts";
import type { Schema, SchemaOutput, ToolJsonSchema } from "./schema.ts";
import type { StorageScope } from "./scope.ts";
import { THINKING_LEVELS } from "./settings.ts";
import type { StateReader, ToolState } from "./state.ts";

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
 * again for a call that a restart reruns. A tool's `check` gets ports of its own, resolved before the approval. It may
 * be async. A throw or rejection fails that call alone with a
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
  /**
   * The model's id for the call. It stays the same across a replay after a restart, and a later call may come with it
   * again, as some providers give the calls of every turn the same ids.
   */
  readonly toolCallId: string;
  /**
   * The call's idempotency key. It is the same in every run of the call and unique across instances and calls, also for
   * a later round's call that the model gave an earlier call's id. A tool with `replay: "safe"` may run again after a
   * crash, so an effect of its must be idempotent by this key, unless running it twice changes nothing.
   */
  readonly requestId: string;
  /**
   * Who approved the call, for a call that waited for a decision: `operator` or `auto`. Absent for a call that waited
   * for none. It comes from the stored decision, so a call that runs again after a restart reads the same.
   */
  readonly approvedBy?: ApprovedBy;
  /** The session's states, which the call reads, and changes as it ends without an error. */
  readonly state: ToolState;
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
   * Set for a call that failed: the model reads the result as an error, as it reads a throw's message, and the result
   * keeps its images and details.
   */
  readonly isError?: boolean;
  /**
   * Images the model reads after `text`, in order, such as a screenshot. A model that takes no images reads a
   * placeholder in their place. Clients see them only as `details` holds them.
   */
  readonly images?: readonly Image[];
  readonly details?: Details;
}

/** What a tool's `check` gets besides the call's arguments. */
export interface CheckContext<Ports = unknown> {
  /** The app's ports, which are the runtime's `ports` or what its `portsFor` resolved for the check. */
  readonly ports: Ports;
  /** Aborts when the call is stopped, because the session is aborted or the instance closes. */
  readonly signal: AbortSignal;
  /** The agent instance the call runs in. */
  readonly scope: StorageScope;
  readonly sessionId: string;
  readonly toolCallId: string;
  /** Reads the session's states. */
  readonly state: StateReader;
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
   * Checks a call before the approval gate, so no operator is asked about one that cannot run or would do nothing. It
   * gets the arguments that `parameters` validated. A throw refuses the call, and the model reads the message. A result
   * answers the call, whose `execute` then never runs. `undefined` lets the call go on to the gate and `execute`.
   *
   * It runs once a call, whether or not the call waits for approval, and again only when it was cut off before the
   * runtime stored what it said. A call that waited for approval before its tool had a `check` is checked before it
   * runs. A decision may come long after the check, so `execute` checks again whatever may have changed meanwhile.
   */
  check?(args: SchemaOutput<Params>, context: CheckContext<Ports>): Promise<ToolResult<Details> | undefined>;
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

interface DelegateBase {
  readonly name: string;
  /** What the model reads to decide when to hand work to the sub-agents. */
  readonly description: string;
  /** The label clients show. It defaults to `name`. */
  readonly label?: string;
  /** The agent's policy decides from the tier whether a call needs approval, as for any tool. */
  readonly tier: string;
  readonly executionMode?: ToolExecutionMode;
}

export interface DelegateSpec<Ports> extends DelegateBase {
  /** The sub-agent the call runs in a child session, with the task the model writes. */
  readonly agent: AgentDefinition<Ports>;
}

/** What a delegate's `start` and `finish` get besides its arguments. */
export interface DelegateContext<Ports = unknown> {
  /** The app's ports, which are the runtime's `ports` or what its `portsFor` resolved for this call. */
  readonly ports: Ports;
  /** Aborts when the call is stopped, because the session is aborted or the instance closes. */
  readonly signal: AbortSignal;
  /** The agent instance the call runs in. */
  readonly scope: StorageScope;
  readonly sessionId: string;
  readonly toolCallId: string;
  /**
   * The call's idempotency key. It is the same in every run of `start` and `finish` and unique across instances and
   * calls, also for a later round's call that the model gave an earlier call's id. Either may run again after a crash,
   * so an effect of theirs must be idempotent by this key.
   */
  readonly requestId: string;
}

/** A task a delegate's `start` hands a sub-agent, which works on it in a child session of its own. */
// oxlint-disable-next-line typescript/no-explicit-any -- any sub-agent fits, whatever its ports
export interface DelegateTask<Ports = any> {
  /** One of the delegate's `agents`. */
  readonly agent: AgentDefinition<Ports>;
  /** What the sub-agent reads, which sees nothing else of the caller's conversation. */
  readonly task: string;
  /** What tells the task from the call's others. It defaults to the agent's kind. */
  readonly key?: string;
  /** The model the child session runs on, in place of the agent's own, else the caller's session's. */
  readonly model?: ModelRef;
  /** The child session's thinking level, in place of the caller's session's. */
  readonly thinkingLevel?: ModelThinkingLevel;
  /** How many tool rounds the child session's run may take, 1 or more, in place of the caller's session's `maxTurns`. */
  readonly maxTurns?: number;
}

/** What a delegate's `start` hands its sub-agents. One that keeps a state gives `DelegateTasksWithState`. */
export interface DelegateTasks<State extends JsonValue = null> {
  /** One or more, whose child sessions run at once. */
  readonly tasks: readonly DelegateTask[];
  readonly state?: State;
}

/** What a delegate's `start` hands its sub-agents, with a state of its own that `finish` gets back. */
export interface DelegateTasksWithState<State extends JsonValue> extends DelegateTasks<State> {
  readonly state: State;
}

/** What came of one of a delegate's tasks. */
export interface DelegateAnswer {
  readonly key: string;
  /** The sub-agent's kind. */
  readonly agent: string;
  readonly sessionId: string;
  /** The sub-agent's answer, or, with `isError`, why its run ended without one. */
  readonly text: string;
  readonly isError: boolean;
  /** The answer as JSON, for a sub-agent with an `output` that gave one it takes. */
  readonly data?: JsonValue;
}

/** `Tasks` is what `start` gives when it hands out work: `state` too, unless `finish` takes `null` for it. */
export interface DelegateTasksSpec<
  Ports,
  Params extends Schema,
  Tasks extends DelegateTasks<JsonValue>,
  State extends JsonValue,
  Details extends JsonValue,
> extends DelegateBase {
  readonly parameters: Params;
  /** Every sub-agent `start` may hand a task. */
  readonly agents: readonly AgentDefinition<Ports>[];
  /**
   * Gives the tasks the call's child sessions work on, or a result, which ends the call without any. It runs once the
   * call passed its gate. The runtime stores what it gives before it makes a child, and `start` never runs again after
   * that. A throw ends the call with an error result the model reads.
   */
  start(args: SchemaOutput<Params>, context: DelegateContext<Ports>): Promise<Tasks | ToolResult<Details>>;
  /**
   * Makes the call's result of its answers, in the order of the tasks, once every child session's run ended. It does
   * not run for a call that is stopped. A throw ends the call with an error result the model reads.
   */
  finish(
    args: SchemaOutput<Params>,
    result: { readonly answers: readonly DelegateAnswer[]; readonly state: State },
    context: DelegateContext<Ports>,
  ): Promise<ToolResult<Details>>;
}

const delegateParameters = z.object({
  task: z.string().describe("The task, complete in itself: the sub-agent sees nothing else of this conversation."),
});

/**
 * A delegate. Its call runs sub-agents in child sessions. One without `start` and `finish` hands its one agent the
 * `task` the model wrote and returns the answer. A runtime runs either with `startDelegate` and `finishDelegate`.
 */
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
  readonly parameters: Schema;
  readonly jsonSchema: ToolJsonSchema;
  readonly agents: readonly AgentDefinition<Ports>[];
  start?(args: unknown, context: DelegateContext<Ports>): Promise<DelegateTasks<JsonValue> | ToolResult>;
  finish?(
    args: unknown,
    result: { readonly answers: readonly DelegateAnswer[]; readonly state: JsonValue },
    context: DelegateContext<Ports>,
  ): Promise<ToolResult>;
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
 * Declares a delegate, a tool whose call runs sub-agents in child sessions of the caller's session. With `agent`, it
 * hands that agent the task the model writes and returns its answer. With `start` and `finish`, it takes parameters of
 * its own, `start` hands tasks to any of `agents`, and `finish` makes the result of their answers. A `start` that gives
 * a `state` gives it whenever it hands out tasks, and `finish` gets `null` from one that never does. A sub-agent's
 * definition is complete before the delegate is, so delegates never loop.
 */
export function defineDelegate<Ports = unknown>(spec: DelegateSpec<Ports>): DelegateDefinition<Ports>;
// The form with a state comes first, since TypeScript types `finish`'s parameters by the first form it tries. It infers
// the state's own type from `DelegateTasks`, which may leave it out, as the results a `start` gives beside tasks do.
export function defineDelegate<
  Ports = unknown,
  Params extends Schema = Schema,
  State extends JsonValue = JsonValue,
  Details extends JsonValue = JsonValue,
>(
  spec: DelegateTasksSpec<Ports, Params, DelegateTasks<State> & DelegateTasksWithState<JsonValue>, State, Details>,
): DelegateDefinition<Ports>;
export function defineDelegate<Ports = unknown, Params extends Schema = Schema, Details extends JsonValue = JsonValue>(
  spec: DelegateTasksSpec<Ports, Params, DelegateTasks, null, Details>,
): DelegateDefinition<Ports>;
export function defineDelegate<Ports>(
  spec: DelegateSpec<Ports> | DelegateTasksSpec<Ports, Schema, DelegateTasks<JsonValue>, JsonValue, JsonValue>,
): DelegateDefinition<Ports> {
  checkTool(spec);
  const base = {
    kind: "delegate" as const,
    name: spec.name,
    description: spec.description,
    label: spec.label ?? spec.name,
    tier: spec.tier,
    ...(spec.executionMode !== undefined && { executionMode: spec.executionMode }),
    replay: "safe" as const,
  };
  if ("agent" in spec) {
    return Object.freeze({
      ...base,
      parameters: delegateParameters,
      jsonSchema: delegateJsonSchema,
      agents: Object.freeze([spec.agent]),
    });
  }
  if (spec.agents.length === 0) throw new TypeError(`Delegate \`${spec.name}\` needs an agent`);
  return Object.freeze({
    ...base,
    parameters: spec.parameters,
    jsonSchema: toolJsonSchema(`Tool \`${spec.name}\`'s parameters`, spec.parameters),
    agents: Object.freeze([...spec.agents]),
    start: (args: unknown, context: DelegateContext<Ports>) => spec.start(args, context),
    finish: (
      args: unknown,
      result: { readonly answers: readonly DelegateAnswer[]; readonly state: JsonValue },
      context: DelegateContext<Ports>,
    ) => spec.finish(args, result, context),
  });
}

/** A task as a runtime stores it: with its key, its agent by kind. */
export interface StartedTask {
  readonly key: string;
  readonly agent: string;
  readonly task: string;
  readonly model?: ModelRef;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly maxTurns?: number;
}

/** What a delegate's call started, as a runtime stores it. It is JSON. */
export interface StartedDelegate {
  readonly tasks: readonly StartedTask[];
  readonly state: JsonValue;
}

/**
 * Starts a delegate's call for a runtime: the tasks it hands out and the state `finish` gets back, or the result that
 * ends the call without any. `args` are the arguments the delegate's parameters validated, and `context` makes what
 * `start` gets, called only for a delegate that has one. It rejects with what `start` threw, and with a `TypeError`
 * for tasks no runtime takes: none, two of one key, one for an agent that is not the delegate's, one with a
 * `thinkingLevel` pi-ai does not have, or one with a `maxTurns` that is not an integer of 1 or more.
 */
export async function startDelegate(
  tool: DelegateDefinition,
  args: unknown,
  context: () => Promise<DelegateContext>,
): Promise<StartedDelegate | { readonly result: ToolResult }> {
  const started =
    tool.start === undefined
      ? { tasks: [{ agent: tool.agents[0]!, task: delegateParameters.parse(args).task }] }
      : await tool.start(args, await context());
  if (!("tasks" in started)) return { result: started };
  const tasks = started.tasks.map(({ agent, task, key = agent.kind, model, thinkingLevel, maxTurns }): StartedTask => ({
    key,
    agent: agent.kind,
    task,
    ...(model !== undefined && { model: { provider: model.provider, modelId: model.modelId } }),
    ...(thinkingLevel !== undefined && { thinkingLevel }),
    ...(maxTurns !== undefined && { maxTurns }),
  }));
  if (tasks.length === 0) throw new TypeError(`Delegate \`${tool.name}\` started no task`);
  const keys = new Set<string>();
  for (const [index, { key, agent, thinkingLevel, maxTurns }] of tasks.entries()) {
    if (!tool.agents.includes(started.tasks[index]!.agent)) {
      throw new TypeError(`Delegate \`${tool.name}\` gave a task to \`${agent}\`, which is not one of its agents`);
    }
    if (keys.has(key)) throw new TypeError(`Delegate \`${tool.name}\` gave two tasks the key \`${key}\``);
    keys.add(key);
    if (thinkingLevel !== undefined && !Object.hasOwn(THINKING_LEVELS, thinkingLevel)) {
      throw new TypeError(
        `Delegate \`${tool.name}\` gave the task \`${key}\` a \`thinkingLevel\` of ${String(thinkingLevel)}, not one of ${Object.keys(THINKING_LEVELS).join(", ")}`,
      );
    }
    if (maxTurns !== undefined && !(Number.isSafeInteger(maxTurns) && maxTurns >= 1)) {
      throw new TypeError(
        `Delegate \`${tool.name}\` gave the task \`${key}\` a \`maxTurns\` of ${String(maxTurns)}, not an integer of 1 or more`,
      );
    }
  }
  const { state = null } = started as DelegateTasks<JsonValue>;
  if (!isJson(state)) throw new TypeError(`Delegate \`${tool.name}\` gave a state that is not JSON`);
  return { tasks, state };
}

/**
 * Ends a delegate's call for a runtime, once every task of `started` has its answer: its result, by `finish`, or the
 * one answer for a delegate without one. It rejects with what `finish` threw, or with the reason the one answer gives.
 */
export async function finishDelegate(
  tool: DelegateDefinition,
  args: unknown,
  result: { readonly answers: readonly DelegateAnswer[]; readonly state: JsonValue },
  context: () => Promise<DelegateContext>,
): Promise<ToolResult> {
  if (tool.finish !== undefined) return tool.finish(args, result, await context());
  const [answer] = result.answers;
  if (answer === undefined || answer.isError) throw new Error(answer?.text ?? "The sub-agent never answered.");
  return { text: answer.text };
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
