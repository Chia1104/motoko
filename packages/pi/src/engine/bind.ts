import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  hook,
  section,
  SubmissionSettled,
  ToolTask,
} from "@earendil-works/pi-durable";
import type {
  ConversationId,
  EntryId,
  Extension,
  HookRegistration,
  TaskId,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";

import type {
  AgentDefinition,
  StorageScope,
  AppToolDefinition,
  DeferredContext,
  DeferredDefinition,
  DelegateAnswer,
  DelegateContext,
  DelegateDefinition,
  PortsTarget,
  RuntimeImages,
  StartedDelegate,
  StateRefused,
  StateUpdate,
  ToolDefinition,
  ToolResult,
} from "@chia1104/motoko-core";
import {
  callRequestId,
  finishDelegate,
  instructionsOf,
  newReplyToken,
  PortsUnavailableError,
  omitOfferedNulls,
  resultImages,
  startDelegate,
  toolState,
  validated,
} from "@chia1104/motoko-core";
import type { ChildSession } from "@chia1104/motoko-wire";

import { isPiTool } from "../tools.ts";

import { answerOf } from "./answers.ts";
import { approvalGate, approvedBy } from "./approvals.ts";
import type { GateAuto } from "./approvals.ts";
import { CallsDoc, delegateDetails, shownDetails, startedCall } from "./calls.ts";
import { withChecksAnswered, withImagesStored } from "./extensions.ts";
import type { AppExtensions, CallCheck, GatedTool } from "./extensions.ts";
import { resolveInput } from "./inputs.ts";
import { REPLY_KEY, ReplySignal } from "./replies.ts";
import { keySession, SessionKeyDoc, SessionsDoc } from "./sessions.ts";
import { callState, changeState, sessionState } from "./state.ts";

const NEVER = new AbortController().signal;

export const extensionName = (agent: AgentDefinition) => `runtime:${agent.kind}`;

interface BindOptions {
  readonly scope: StorageScope;
  readonly ports: (target: PortsTarget) => unknown;
  readonly portsFailed: (target: PortsTarget, error: unknown) => void;
  /** Reports a state of a session whose stored value its schema refuses. */
  readonly stateRefused: (sessionId: string) => StateRefused;
  readonly app: () => AppExtensions;
  readonly nestedApprovalTimeoutMs: number;
  /** Asks the app's `autoApprove` about the calls the gate holds, when the runtime has one. */
  readonly auto?: GateAuto | undefined;
  /** Stops a run of a session that spent its budget, before its first request. */
  readonly budgetGate: HookRegistration;
  /** The runtime's image store, if it has one, for the images a tool's `check` answers with. */
  readonly images?: RuntimeImages | undefined;
  /** Keep the images of tool results in the image store, and read them for each model request. */
  readonly imageHooks: readonly HookRegistration[];
  /** Applies the `configure` of the agent's inputs that wait for the next run, at the end of the run going on. */
  readonly inputChanges: HookRegistration;
  /** Runs `work` with a child session's events followed, so the run it starts there is followed from its start. */
  readonly whileFollowing: <T>(id: ConversationId, work: () => Promise<T>) => Promise<T>;
}

/** The app's ports for a call. A resolver that fails is reported, and rejects with a `PortsUnavailableError`. */
async function portsFor({ ports, portsFailed }: BindOptions, target: PortsTarget): Promise<unknown> {
  try {
    return await ports(target);
  } catch (error) {
    portsFailed(target, error);
    throw new PortsUnavailableError(target.toolName, error);
  }
}

/** The `requestId` of a call, which its task's id tells from the session's other calls. */
async function requestIdOf(
  tool: ToolDefinition,
  scope: StorageScope,
  api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId" | "snapshot">,
  context: Context,
): Promise<string> {
  const key = (await api.snapshot(SessionKeyDoc, api.conversationId, context))?.key;
  const session = key === undefined ? String(api.conversationId) : `${api.conversationId}:${key}`;
  return callRequestId(tool.kind, scope, session, api.callId, api.taskId);
}

/** The changes of a call whose `execute` ended well, until its result is final. */
interface PendingChange {
  /** The signal of the run of the call that made them. */
  readonly signal: AbortSignal;
  commit(context: Context): Promise<void>;
}

type PendingChanges = Map<TaskId, PendingChange>;

function toPiTool(tool: AppToolDefinition, options: BindOptions, changes: PendingChanges): ToolRegistration {
  const { scope } = options;
  const { schema, offered } = tool.jsonSchema;
  const pi = isPiTool(tool) ? tool.pi : undefined;
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: tool.replay,
    callers: ["model"],
    ...(tool.executionMode !== undefined && { executionMode: tool.executionMode }),
    ...pi,
    prepareArguments: (args: unknown) => omitOfferedNulls(schema, args) as Record<string, unknown>,
    async execute(args, api, context: Context) {
      const parsed = validated(tool.parameters, args);
      if (!parsed.success) throw new Error(parsed.error);
      const signal = context.abortSignal ?? NEVER;
      const target: PortsTarget = {
        scope,
        sessionId: String(api.conversationId),
        toolCallId: api.callId,
        toolName: tool.name,
        signal,
      };
      const ports = await portsFor(options, target);
      const approver = await approvedBy(api, context);
      const requestId = await requestIdOf(tool, scope, api, context);
      // A call stopped while its ports and decision were read starts no work, since a tool that waits for the abort
      // listens only from its start.
      signal.throwIfAborted();
      const refused = options.stateRefused(target.sessionId);
      const { state, end } = toolState(() => callState(api, context), refused);
      let result: ToolResult;
      let updates: readonly StateUpdate[];
      try {
        result = await tool.execute(parsed.data, {
          ports,
          signal,
          scope,
          sessionId: target.sessionId,
          toolCallId: api.callId,
          requestId,
          ...(approver !== undefined && { approvedBy: approver }),
          state,
          output: (text) => api.output(text),
          update: (details) => api.details(details, context),
        });
      } finally {
        updates = end();
      }
      const returned = appResultOf(tool, result);
      if (updates.length > 0 && result.isError !== true) {
        changes.set(api.taskId, { signal, commit: (context) => changeState(api, updates, refused, context) });
      }
      return returned;
    },
  });
}

/**
 * Whether pi-durable ends a nested call with an error for its `structuredOutput`, which it checks after every hook. It
 * only drops such output of the model's own call.
 */
function breaksOutput(tool: ToolDefinition | undefined, { structuredOutput, isError }: ToolExecutionResult): boolean {
  const schema = tool !== undefined && isPiTool(tool) ? tool.pi.structuredOutputSchema : undefined;
  if (schema === undefined) return structuredOutput !== undefined;
  if (structuredOutput === undefined) return isError !== true;
  return !compile(schema, { formats, unresolvedRefs: "reject" }).check(structuredOutput);
}

/**
 * Commits what a call changed of its session's states once its result is final. It is the last hook, as the image store
 * and the app's hooks may still make the result an error, which changes nothing.
 */
const landChanges = (agent: AgentDefinition, changes: PendingChanges): HookRegistration =>
  hook(ToolTask, {
    async afterTool(call, result, api, context) {
      const change = changes.get(api.taskId);
      changes.delete(api.taskId);
      if (change === undefined || change.signal.aborted || result.isError === true) return undefined;
      if (call.parent !== undefined && breaksOutput(agent.tool(call.name), result)) return undefined;
      try {
        await change.commit(context);
        return undefined;
      } catch (error) {
        if (change.signal.aborted) throw error;
        // The tool ran already, so its call ends with an error the model reads.
        const { details: _details, structuredOutput: _structuredOutput, ...rest } = result;
        return { ...rest, output: text(messageOf(error)), isError: true };
      }
    },
  });

/** What an app tool's `execute` or `check` returned, as pi-durable takes it. */
function appResultOf(tool: AppToolDefinition, result: ToolResult) {
  // SAFETY: only a pi tool with a `structuredOutput` schema returns it, and pi-durable checks it against that schema,
  // which is a schema of JSON.
  const structuredOutput = isPiTool(tool)
    ? (result as { readonly structuredOutput?: JsonValue }).structuredOutput
    : undefined;
  return {
    ...resultOf(tool.name, result),
    ...(result.details !== undefined && { details: result.details }),
    ...(structuredOutput !== undefined && { structuredOutput }),
  };
}

/** An app tool's `check`, as the gate runs it: on validated arguments, with ports of its own. */
const checkOf =
  (tool: AppToolDefinition, options: BindOptions): CallCheck =>
  async (call, api, context) => {
    const parsed = validated(tool.parameters, call.arguments);
    if (!parsed.success) throw new Error(parsed.error);
    const { scope } = options;
    const signal = context.abortSignal ?? NEVER;
    const sessionId = String(api.conversationId);
    const ports = await portsFor(options, { scope, sessionId, toolCallId: call.id, toolName: tool.name, signal });
    signal.throwIfAborted();
    const state = sessionState(api, context, options.stateRefused(sessionId));
    const result = await tool.check!(parsed.data, { ports, signal, scope, sessionId, toolCallId: call.id, state });
    return result && appResultOf(tool, result);
  };

/** What the gate judges a call by: its tool as the catalog has it, with the checks of a tool of the agent's own. */
function gatedTool(agent: AgentDefinition, name: string, options: BindOptions): GatedTool {
  const gated = options.app().catalog.tool(agent.kind, name);
  const tool = agent.tool(name);
  if (tool === undefined) return gated;
  return {
    ...gated,
    refusal(args) {
      const parsed = validated(tool.parameters, args);
      return parsed.success ? undefined : parsed.error;
    },
    ...(tool.kind === "app" &&
      tool.check !== undefined && { check: withImagesStored(checkOf(tool, options), options) }),
  };
}

/**
 * The agent's `answer`: it runs no app code and takes no ports, and asks to end the run, which pi-durable does once
 * every call of the round asks it. Only the model may call it, since a script's call ends no run.
 */
function toAnswer(tool: AppToolDefinition): ToolRegistration {
  const { schema, offered } = tool.jsonSchema;
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: "safe",
    callers: ["model"],
    prepareArguments: (args: unknown) => omitOfferedNulls(schema, args) as Record<string, unknown>,
    async execute(args) {
      const parsed = validated(tool.parameters, args);
      if (!parsed.success) throw new Error(parsed.error);
      return { output: [{ type: "text", text: "Answered." }], control: { terminate: true } };
    },
  });
}

const STARTED = "runtime.delegate";
const CHILDREN = "runtime.children";
const GAVE_NULL = "runtime.nullDetails";

const agentIn = (tool: DelegateDefinition, kind: string): AgentDefinition => {
  const agent = tool.agents.find((each) => each.kind === kind);
  if (agent === undefined) throw new Error(`Delegate \`${tool.name}\` has no agent \`${kind}\``);
  return agent;
};

const text = (value: string) => [{ type: "text" as const, text: value }];

/** A tool's result as pi-durable takes it, but for its details. */
const resultOf = (name: string, result: ToolResult) => ({
  output: [
    ...text(result.text),
    ...resultImages(name, result.images).map(({ mimeType, data }) => ({ type: "image" as const, mimeType, data })),
  ],
  ...(result.isError === true && { isError: true }),
});

/**
 * A delegate's own details, or `null` for none, since pi-durable takes the call's live details in place of none. A memo
 * tells the `null` a delegate gave from it.
 */
async function ownDetails({ details }: ToolResult, api: ToolExecutionApi, context: Context): Promise<JsonValue> {
  if (details === null) await api.memo(GAVE_NULL, true, context);
  return details ?? null;
}

/** The key of the signal a child session's answer comes by. A child without a key was asked before one could have it. */
const answeredKey = (key: string | undefined) => (key === undefined ? "answered" : `answered:${key}`);

/**
 * A delegate for pi-durable. Only the model may call it. A tool that called it through `executeTool()`, as a code mode
 * script does, would hold its process for as long as the children work, and a nested call has no tool item to name the
 * children, so nobody could follow one or decide the call it waits in.
 */
function toDelegate(
  tool: DelegateDefinition,
  extensionOf: (agent: AgentDefinition) => Extension,
  options: BindOptions,
): ToolRegistration {
  const { schema, offered } = tool.jsonSchema;
  const { scope, app } = options;
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: "safe",
    callers: ["model"],
    ...(tool.executionMode !== undefined && { executionMode: tool.executionMode }),
    prepareArguments: (args: unknown) => omitOfferedNulls(schema, args) as Record<string, unknown>,
    async execute(args, api, context: Context) {
      const parsed = validated(tool.parameters, args);
      if (!parsed.success) throw new Error(parsed.error);
      const signal = context.abortSignal ?? NEVER;
      const sessionId = String(api.conversationId);
      const contextOf = async (): Promise<DelegateContext> => {
        const ports = await portsFor(options, {
          scope,
          sessionId,
          toolCallId: api.callId,
          toolName: tool.name,
          signal,
        });
        const requestId = await requestIdOf(tool, scope, api, context);
        signal.throwIfAborted();
        return {
          ports,
          signal,
          scope,
          sessionId,
          toolCallId: api.callId,
          requestId,
        };
      };
      // SAFETY: what a delegate started is JSON, which a memo keeps as it is.
      let started = (await api.memo(STARTED, context)) as StartedDelegate | undefined;
      if (started === undefined) {
        const given = await startDelegate(tool, parsed.data, contextOf);
        signal.throwIfAborted();
        if ("result" in given) {
          await api.memo(CHILDREN, [], context);
          return { ...resultOf(tool.name, given.result), details: await ownDetails(given.result, api, context) };
        }
        started = (await api.memo(STARTED, given as unknown as JsonValue, context)) as unknown as StartedDelegate;
      }
      const { tasks, state } = started;
      const requestId = `delegate:${api.callId}`;
      const children = await api.commit(async (tx) => {
        // Table reads come before the commit's first write.
        const owned = (await tx.scanConversations({ ownerTaskId: api.taskId }, tasks.length)).items;
        const submitted = new Set<ConversationId>();
        for (const { id } of owned) {
          if ((await tx.submissionByRequest(id, requestId)) !== undefined) submitted.add(id);
        }
        const sessions = await tx.doc(SessionsDoc);
        if (owned.length > 0) {
          return tasks.map((task) => {
            const child = owned.find(({ id }) => {
              const record = sessions.sessions[String(id)];
              return (record?.parent?.key ?? record?.agent) === task.key;
            });
            if (child === undefined) throw new Error(`The child session of task \`${task.key}\` is gone`);
            const key = sessions.sessions[String(child.id)]?.parent?.key;
            return { ...task, id: child.id, answered: answeredKey(key), submitted: submitted.has(child.id) };
          });
        }
        const calls = await tx.doc(CallsDoc, api.conversationId);
        const made = [];
        for (const task of tasks) {
          const agent = agentIn(tool, task.agent);
          const model = task.model ?? agent.model;
          const { id } = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
          // The child starts as a copy of its parent's agent. It takes the sub-agent's extension after the app's
          // extensions that select the sub-agent, all of the sub-agent's tools, the task's or its own model, and what
          // else the task sets.
          await configure(tx, id, {
            extensions: app().selectionOf(agent.kind, extensionOf(agent)),
            tools: null,
            ...(model !== undefined && { model }),
            ...(task.thinkingLevel !== undefined && { thinkingLevel: task.thinkingLevel }),
            ...(task.maxTurns !== undefined && { maxTurns: task.maxTurns }),
          });
          await keySession(tx, id);
          const createdAt = Date.now();
          sessions.sessions[String(id)] = {
            createdAt,
            updatedAt: createdAt,
            agent: agent.kind,
            parent: { sessionId, toolCallId: api.callId, key: task.key },
          };
          made.push({ ...task, id, answered: answeredKey(task.key), submitted: false });
        }
        calls.calls[api.callId] = { kind: "delegate", taskId: api.taskId };
        return made;
      }, context);
      const named = children.map(({ key, id, agent }) => ({ key, sessionId: String(id), agent }));
      await api.memo(CHILDREN, named, context);
      if (api.wake === undefined) await api.details(delegateDetails(named), context);

      const settled = await Promise.all(
        children.map(({ answered }) => api.readSignal(SubmissionSettled, answered, context)),
      );
      const waiting = children.filter((_child, index) => settled[index] === undefined);
      if (waiting.length > 0) {
        // Every input is resolved before any is submitted, so an app's `context` that throws ends the call with no
        // child at work.
        const inputs = await Promise.all(
          waiting
            .filter(({ submitted }) => !submitted)
            .map(async ({ id, agent, task, answered }) => ({
              id,
              answered,
              resolved: await resolveInput(app().contextsOf(agent), {
                session: { id: String(id) },
                text: task,
                steer: false,
              }),
            })),
        );
        for (const { id, answered, resolved } of inputs) {
          const child = await api.conversation(id, context);
          if (child === undefined) throw new Error(`The child session ${id} of call ${api.callId} is gone`);
          await options.whileFollowing(id, () =>
            child.submit(
              {
                type: "input",
                content: resolved.content,
                requestId,
                ...(resolved.entry !== undefined && { entry: resolved.entry }),
                notify: { taskId: api.taskId, key: answered },
              },
              context,
            ),
          );
        }
        return { kind: "sleep", signals: waiting.map(({ answered }) => SubmissionSettled.key(answered)) };
      }

      const read = (id: EntryId) => api.commit((tx) => tx.entry(AssistantEntry, id), context);
      const answers: DelegateAnswer[] = [];
      for (const [index, child] of named.entries()) {
        const signalled = settled[index]!;
        answers.push({
          ...child,
          ...(signalled.kind === "expired"
            ? { text: "The sub-agent never answered.", isError: true }
            : await answerOf(agentIn(tool, child.agent), signalled.value, read, "The sub-agent", api)),
        });
      }
      try {
        const result = await finishDelegate(tool, parsed.data, { answers, state }, contextOf);
        return { ...resultOf(tool.name, result), details: await ownDetails(result, api, context) };
      } catch (error) {
        if (signal.aborted) throw error;
        return { output: text(messageOf(error)), isError: true, details: null };
      }
    },
  });
}

/**
 * Keeps the child sessions a delegate's call made in its result's details, beside the details the call ended with. It
 * runs after the app's hooks and the image store's, so those see the delegate's own details, and a result one of them
 * replaced still names its children.
 */
const keepChildren = (agent: AgentDefinition): HookRegistration =>
  hook(ToolTask, {
    async afterTool(call, result, api, context) {
      if (agent.tool(call.name)?.kind !== "delegate") return undefined;
      const made = await api.memo<ChildSession[]>(CHILDREN, context);
      // A call that never got to its children has none to keep. One that made its child before a call could make
      // several, and that an abort then cut off, still names it in its details.
      if (made === undefined && result.details === undefined) return undefined;
      const { children = [], details } = shownDetails(result.details, made === undefined);
      const none = details === null && (await api.memo(GAVE_NULL, context)) !== true;
      return {
        ...result,
        details: delegateDetails(made ?? children, none ? undefined : (details as JsonValue | undefined)),
      };
    },
  });

// This is a type alias, not an interface, because a memo must be a pi `JsonValue`.
// oxlint-disable-next-line typescript/consistent-type-definitions
type Waiting = { token: string; until: number };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A deferred tool for pi-durable. Only the model may call it. A tool that called it through `executeTool()`, as a code
 * mode script does, would hold its process for as long as the call waits, and `applyReply` finds only the model's calls.
 */
function toDeferred(tool: DeferredDefinition, options: BindOptions): ToolRegistration {
  const { schema, offered } = tool.jsonSchema;
  const { scope } = options;
  const contextOf = async (api: ToolExecutionApi, waiting: Waiting, context: Context): Promise<DeferredContext> => {
    const signal = context.abortSignal ?? NEVER;
    const sessionId = String(api.conversationId);
    const target = { scope, sessionId, toolCallId: api.callId, toolName: tool.name, signal };
    const ports = await portsFor(options, target);
    return {
      ports,
      signal,
      scope,
      sessionId,
      toolCallId: api.callId,
      requestId: await requestIdOf(tool, scope, api, context),
      replyTo: { scope, sessionId, toolCallId: api.callId, token: waiting.token },
    };
  };
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: "safe",
    callers: ["model"],
    ...(tool.executionMode !== undefined && { executionMode: tool.executionMode }),
    prepareArguments: (args: unknown) => omitOfferedNulls(schema, args) as Record<string, unknown>,
    async execute(args, api, context: Context) {
      const parsed = validated(tool.parameters, args);
      if (!parsed.success) throw new Error(parsed.error);
      const reply = await api.readSignal(ReplySignal, REPLY_KEY, context);
      if (reply?.kind === "value") {
        return { output: text(reply.value.text), ...(reply.value.isError && { isError: true }) };
      }
      if (reply !== undefined || api.wake?.reason === "time") {
        return { output: text("No reply came in time."), isError: true };
      }
      const waiting = await api.memo<Waiting>(
        "runtime.deferred",
        { token: newReplyToken(), until: api.now() + tool.timeoutMs },
        context,
      );
      await api.commit(async (tx) => {
        const calls = await tx.doc(CallsDoc, api.conversationId);
        if (startedCall(calls.calls, api.callId, api.taskId) === undefined) {
          calls.calls[api.callId] = { kind: "reply", token: waiting.token, until: waiting.until, taskId: api.taskId };
        }
      }, context);
      const deferred = await contextOf(api, waiting, context);
      try {
        await tool.start(parsed.data, deferred);
      } catch (error) {
        return { output: text(messageOf(error)), isError: true };
      }
      return { kind: "sleep", signals: [ReplySignal.key(REPLY_KEY)], until: waiting.until };
    },
    async cancel(args, api, context: Context) {
      const waiting = await api.memo<Waiting>("runtime.deferred", context);
      const parsed = validated(tool.parameters, args);
      if (tool.cancel === undefined || waiting === undefined || !parsed.success) return;
      // Ports that fail to resolve are reported, and leave nothing to cancel with.
      const deferred = await contextOf(api, waiting, context).catch(() => undefined);
      if (deferred === undefined) return;
      await tool.cancel(parsed.data, deferred);
    },
  });
}

export interface AgentExtensions {
  readonly own: Extension;
  readonly subAgents: readonly Extension[];
}

export function agentExtensions(root: AgentDefinition, options: BindOptions): AgentExtensions {
  const extensions = new Map<string, Extension>();
  const changes: PendingChanges = new Map();
  const extensionOf = (agent: AgentDefinition): Extension => {
    const known = extensions.get(agent.kind);
    if (known !== undefined) return known;
    const extension = defineExtension({
      name: extensionName(agent),
      tools: [
        ...agent.tools.map((tool) => {
          switch (tool.kind) {
            case "app":
              return withChecksAnswered(toPiTool(tool, options, changes), options);
            case "delegate":
              return toDelegate(tool, extensionOf, options);
            case "deferred":
              return toDeferred(tool, options);
          }
        }),
        ...(agent.answer === undefined ? [] : [toAnswer(agent.answer)]),
      ],
      // Untagged, under a key no tagged section of an app's can take, as a tag holds no `:`.
      sections: [section("runtime:agent", () => instructionsOf(agent), { tag: false })],
      hooks: [
        approvalGate(agent, (name) => gatedTool(agent, name, options), options.nestedApprovalTimeoutMs, options.auto),
        options.budgetGate,
        ...options.imageHooks,
        keepChildren(agent),
        landChanges(agent, changes),
        // Only the agent's own sessions take inputs with a `configure`: a child session takes only its delegate's task.
        ...(agent === root ? [options.inputChanges] : []),
      ],
    });
    extensions.set(agent.kind, extension);
    for (const tool of agent.tools) if (tool.kind === "delegate") tool.agents.forEach(extensionOf);
    return extension;
  };
  const own = extensionOf(root);
  return { own, subAgents: [...extensions.values()].filter((extension) => extension !== own) };
}
