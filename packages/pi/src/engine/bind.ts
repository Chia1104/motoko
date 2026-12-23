import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  section,
  SubmissionSettled,
} from "@earendil-works/pi-durable";
import type {
  EntryId,
  Extension,
  HookRegistration,
  SignalState,
  ToolExecutionApi,
  ToolRegistration,
} from "@earendil-works/pi-durable";

import type {
  AgentDefinition,
  StorageScope,
  AppToolDefinition,
  DeferredContext,
  DeferredDefinition,
  DelegateDefinition,
  PortsTarget,
} from "@chia1104/motoko-core";
import {
  deferredRequestId,
  instructionsOf,
  newReplyToken,
  PortsUnavailableError,
  omitOfferedNulls,
  resultImages,
  validated,
} from "@chia1104/motoko-core";

import { isPiTool } from "../tools.ts";

import { answerOf } from "./answers.ts";
import type { Settled } from "./answers.ts";
import { approvalGate, approvedBy } from "./approvals.ts";
import type { GateAuto } from "./approvals.ts";
import { CallsDoc, startedCall } from "./calls.ts";
import type { AppExtensions } from "./extensions.ts";
import { resolveInput } from "./inputs.ts";
import { REPLY_KEY, ReplySignal } from "./replies.ts";
import { SessionsDoc } from "./sessions.ts";

const NEVER = new AbortController().signal;

export const extensionName = (agent: AgentDefinition) => `runtime:${agent.kind}`;

interface BindOptions {
  readonly scope: StorageScope;
  readonly ports: (target: PortsTarget) => unknown;
  readonly portsFailed: (target: PortsTarget, error: unknown) => void;
  readonly app: () => AppExtensions;
  readonly nestedApprovalTimeoutMs: number;
  /** Asks the app's `autoApprove` about the calls the gate holds, when the runtime has one. */
  readonly auto?: GateAuto | undefined;
  /** Stops a run of a session that spent its budget, before its first request. */
  readonly budgetGate: HookRegistration;
  /** Keep the images of tool results in the image store, and read them for each model request. */
  readonly imageHooks: readonly HookRegistration[];
  /** Applies the `configure` of the agent's inputs that wait for the next run, at the end of the run going on. */
  readonly inputChanges: HookRegistration;
}

function toPiTool(tool: AppToolDefinition, { scope, ports: portsOf, portsFailed }: BindOptions): ToolRegistration {
  const { schema, offered } = tool.jsonSchema;
  const pi = isPiTool(tool) ? tool.pi : undefined;
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: tool.replay,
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
      let ports: unknown;
      try {
        ports = await portsOf(target);
      } catch (error) {
        portsFailed(target, error);
        throw new PortsUnavailableError(tool.name, error);
      }
      const approver = await approvedBy(api, context);
      // A call stopped while its ports and decision were read starts no work, since a tool that waits for the abort
      // listens only from its start.
      signal.throwIfAborted();
      const result = await tool.execute(parsed.data, {
        ports,
        signal,
        scope,
        sessionId: target.sessionId,
        toolCallId: api.callId,
        ...(approver !== undefined && { approvedBy: approver }),
        output: (text) => api.output(text),
        update: (details) => api.details(details, context),
      });
      // SAFETY: only a pi tool with a `structuredOutput` schema returns it, and pi-durable checks it against that
      // schema, which is a schema of JSON.
      const structuredOutput =
        pi === undefined ? undefined : (result as { readonly structuredOutput?: JsonValue }).structuredOutput;
      const images = resultImages(tool.name, result.images);
      return {
        output: [
          { type: "text", text: result.text },
          ...images.map(({ mimeType, data }) => ({ type: "image" as const, mimeType, data })),
        ],
        ...(result.details !== undefined && { details: result.details }),
        ...(structuredOutput !== undefined && { structuredOutput }),
      };
    },
  });
}

/**
 * The agent's `answer`: it runs no app code and takes no ports, and asks to end the run, which pi-durable does once
 * every call of the round asks it.
 */
function toAnswer(tool: AppToolDefinition): ToolRegistration {
  const { schema, offered } = tool.jsonSchema;
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: "safe",
    prepareArguments: (args: unknown) => omitOfferedNulls(schema, args) as Record<string, unknown>,
    async execute(args) {
      const parsed = validated(tool.parameters, args);
      if (!parsed.success) throw new Error(parsed.error);
      return { output: [{ type: "text", text: "Answered." }], control: { terminate: true } };
    },
  });
}

const ANSWERED = "answered";

const text = (value: string) => [{ type: "text" as const, text: value }];

async function delegateResult(
  settled: SignalState<Settled>,
  api: ToolExecutionApi,
  agent: AgentDefinition,
  context: Context,
) {
  if (settled.kind === "expired") return { output: text("The sub-agent never answered."), isError: true };
  const record = settled.value;
  const details = { sessionId: String(record.conversationId), agent: agent.kind };
  const read = (id: EntryId) => api.commit((tx) => tx.entry(AssistantEntry, id), context);
  const answer = await answerOf(agent, record, read, "The sub-agent", api);
  return { output: text(answer.text), ...(answer.isError && { isError: true }), details };
}

function toDelegate(
  tool: DelegateDefinition,
  extensionOf: (agent: AgentDefinition) => Extension,
  app: () => AppExtensions,
): ToolRegistration {
  const { schema, offered } = tool.jsonSchema;
  const { agent } = tool;
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: "safe",
    ...(tool.executionMode !== undefined && { executionMode: tool.executionMode }),
    prepareArguments: (args: unknown) => omitOfferedNulls(schema, args) as Record<string, unknown>,
    async execute(args, api, context: Context) {
      const parsed = validated(tool.parameters, args);
      if (!parsed.success) throw new Error(parsed.error);
      const settled = await api.readSignal(SubmissionSettled, ANSWERED, context);
      if (settled !== undefined) return delegateResult(settled, api, agent, context);
      const requestId = `delegate:${api.callId}`;
      const { childId, submitted } = await api.commit(async (tx) => {
        // Table reads come before the commit's first write.
        const owned = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (owned !== undefined) {
          return { childId: owned.id, submitted: (await tx.submissionByRequest(owned.id, requestId)) !== undefined };
        }
        const sessions = await tx.doc(SessionsDoc);
        const calls = await tx.doc(CallsDoc, api.conversationId);
        const { id } = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
        // The child starts as a copy of its parent's agent. It takes the sub-agent's extension after the app's
        // extensions that select the sub-agent, all of the sub-agent's tools, and its model when it names one.
        await configure(tx, id, {
          extensions: app().selectionOf(agent.kind, extensionOf(agent)),
          tools: null,
          ...(agent.model !== undefined && { model: agent.model }),
        });
        const createdAt = Date.now();
        sessions.sessions[String(id)] = {
          createdAt,
          updatedAt: createdAt,
          agent: agent.kind,
          parent: { sessionId: String(api.conversationId), toolCallId: api.callId },
        };
        calls.calls[api.callId] = { kind: "delegate", sessionId: String(id), taskId: api.taskId };
        return { childId: id, submitted: false };
      }, context);
      const details: JsonValue = { sessionId: String(childId), agent: agent.kind };
      await api.details(details, context);
      const child = await api.conversation(childId, context);
      if (child === undefined) throw new Error(`The child session ${childId} of call ${api.callId} is gone`);
      const { task } = parsed.data;
      // A rerun that finds the task submitted resubmits it plain, since the submission returns the first as it is.
      const resolved = submitted
        ? { content: task, entry: undefined }
        : await resolveInput(app().contextsOf(agent.kind), {
            session: { id: String(childId) },
            text: task,
            steer: false,
          });
      await child.submit(
        {
          type: "input",
          content: resolved.content,
          requestId,
          ...(resolved.entry !== undefined && { entry: resolved.entry }),
          notify: { taskId: api.taskId, key: ANSWERED },
        },
        context,
      );
      return { kind: "sleep", signals: [SubmissionSettled.key(ANSWERED)] };
    },
  });
}

// This is a type alias, not an interface, because a memo must be a pi `JsonValue`.
// oxlint-disable-next-line typescript/consistent-type-definitions
type Waiting = { token: string; until: number };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function toDeferred(tool: DeferredDefinition, { scope, ports: portsOf, portsFailed }: BindOptions): ToolRegistration {
  const { schema, offered } = tool.jsonSchema;
  const contextOf = async (
    api: ToolExecutionApi,
    waiting: Waiting,
    signal: AbortSignal,
  ): Promise<DeferredContext | PortsUnavailableError> => {
    const sessionId = String(api.conversationId);
    const target: PortsTarget = { scope, sessionId, toolCallId: api.callId, toolName: tool.name, signal };
    let ports: unknown;
    try {
      ports = await portsOf(target);
    } catch (error) {
      portsFailed(target, error);
      return new PortsUnavailableError(tool.name, error);
    }
    return {
      ports,
      signal,
      scope,
      sessionId,
      toolCallId: api.callId,
      requestId: deferredRequestId(scope, sessionId, api.callId, api.taskId),
      replyTo: { scope, sessionId, toolCallId: api.callId, token: waiting.token },
    };
  };
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: offered,
    replay: "safe",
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
      const deferred = await contextOf(api, waiting, context.abortSignal ?? NEVER);
      if (deferred instanceof PortsUnavailableError) throw deferred;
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
      const deferred = await contextOf(api, waiting, context.abortSignal ?? NEVER);
      if (deferred instanceof PortsUnavailableError) return;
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
  const extensionOf = (agent: AgentDefinition): Extension => {
    const known = extensions.get(agent.kind);
    if (known !== undefined) return known;
    const extension = defineExtension({
      name: extensionName(agent),
      tools: [
        ...agent.tools.map((tool) => {
          switch (tool.kind) {
            case "app":
              return toPiTool(tool, options);
            case "delegate":
              return toDelegate(tool, extensionOf, options.app);
            case "deferred":
              return toDeferred(tool, options);
          }
        }),
        ...(agent.answer === undefined ? [] : [toAnswer(agent.answer)]),
      ],
      // Untagged, under a key no tagged section of an app's can take, as a tag holds no `:`.
      sections: [section("runtime:agent", () => instructionsOf(agent), { tag: false })],
      hooks: [
        approvalGate(
          agent,
          (name) => options.app().catalog.tool(agent.kind, name),
          options.nestedApprovalTimeoutMs,
          options.auto,
        ),
        options.budgetGate,
        ...options.imageHooks,
        // Only the agent's own sessions take inputs with a `configure`: a child session takes only its delegate's task.
        ...(agent === root ? [options.inputChanges] : []),
      ],
    });
    extensions.set(agent.kind, extension);
    for (const tool of agent.tools) if (tool.kind === "delegate") extensionOf(tool.agent);
    return extension;
  };
  const own = extensionOf(root);
  return { own, subAgents: [...extensions.values()].filter((extension) => extension !== own) };
}
