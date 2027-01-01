import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { formatThrownValue } from "@earendil-works/pi-ai";
import type { JsonValue as ModelJsonValue } from "@earendil-works/pi-ai";
import { operationSignal } from "@earendil-works/pi-ai/utils/abort";
import { defineDoc, defineSignal, hook, LiveDoc, ToolTask } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Harness,
  HookApi,
  HookRegistration,
  JsonObject,
  SignalState,
  TaskId,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolHookCall,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";

import type {
  AgentDefinition,
  ApprovedBy,
  ApprovalCall,
  ApprovalDecision,
  ApprovalOutcome,
  ApprovalRule,
  StateRefused,
  StorageScope,
} from "@chia1104/motoko-core";
import {
  ApprovalNotPendingError,
  declinedText,
  gateOf,
  modelCallId,
  repliesCost,
  RUN_COST_LIMIT_TEXT,
  toolCallLimitText,
} from "@chia1104/motoko-core";

import { callIdIn, callsOf, withUniqueCalls } from "./calls.ts";
import type { EpochMs } from "./calls.ts";
import { checkedCall, MODEL_ARGS } from "./extensions.ts";
import type { CallApi, Checked, GatedTool } from "./extensions.ts";
import { isObject, runRules, runUpTo } from "./inputs.ts";
import { SessionsDoc, withChildren } from "./sessions.ts";
import { sessionState } from "./state.ts";
import { sessionsSpent } from "./usage.ts";

const context = BACKGROUND_CONTEXT;

const ApprovalSignal = defineSignal({
  name: "runtime.approval",
  version: 1,
  schema: obj({ approved: bool(), comment: opt(str()) }),
});

type StoredDecision = {
  approved: boolean;
  comment?: string;
  args?: JsonObject;
  /** The app's `autoApprove` decided it, and no question came before it. */
  auto?: true;
  at: EpochMs;
};

/** The decisions of a session's calls, by the calls' unique ids. */
export type Decisions = Readonly<Record<string, StoredDecision>>;

export const ApprovalsDoc = defineDoc<{ decisions: Record<string, StoredDecision> }>({
  kind: "runtime.approvals",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ decisions: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

export function ruleOf(
  sessions: Readonly<{ sessions: Readonly<Record<string, { readonly requiresApproval?: ApprovalRule }>> }> | undefined,
  conversationId: ConversationId,
): ApprovalRule | undefined {
  return sessions?.sessions[String(conversationId)]?.requiresApproval;
}

/**
 * pi-durable runs the whole `call` phase again at every wake, registry change and decision, and an app hook may rewrite
 * the call anew on each pass.
 */
const GATE_ARGS = "motoko.gate.args";

const GATE_UNTIL = "motoko.gate.until";

/** Set when the call goes to the app's `autoApprove` before an operator is asked. */
const GATE_CHECK = "motoko.gate.check";

/** What the app's `autoApprove` said of the call: `true` lets it run, `false` asks the operator. */
const GATE_AUTO = "motoko.gate.auto";

/**
 * Why the call was refused before an operator was asked: its tool's `check` threw, its parameters refuse the arguments,
 * or it is past a limit of its run. The model reads it as it is, and a check that threw runs no more.
 */
const GATE_REFUSED = "motoko.gate.refused";

export const NO_DECISION_IN_TIME = "No decision arrived in time.";

const isList = (value: ModelJsonValue): value is readonly ModelJsonValue[] => Array.isArray(value);

/** Whether two JSON values are equal whatever the order of their objects' keys. A JSON column may reorder the keys. */
function sameJson(a: ModelJsonValue | undefined, b: ModelJsonValue | undefined): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (isList(a) || isList(b)) {
    return isList(a) && isList(b) && a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
  );
}

/**
 * What the gate memoized on a call it holds: the arguments the call is asked about, and whether it is `held` from the
 * operator, because the app's `autoApprove` has not answered yet or let it run and its approval has not landed yet.
 */
export interface GateMemo {
  readonly args: JsonObject;
  readonly held: boolean;
}

export async function gateOfTask(harness: Harness, taskId: TaskId): Promise<GateMemo | undefined> {
  const memos = (await harness.getTask(taskId, context))?.memos;
  const args = memos?.[GATE_ARGS];
  if (!isObject(args)) return undefined;
  return { args, held: memos?.[GATE_CHECK] === true && memos[GATE_AUTO] !== false };
}

/** Core's `AutoApprove`, which also reads the committed state of the call's session, as pi-durable's hooks do. */
export type PiAutoApprove = (call: ApprovalCall, api: CallApi, context: Context) => boolean | Promise<boolean>;

/** What the gate hands the app's `autoApprove`, and how it approves a call that `autoApprove` let run. */
export interface GateAuto {
  /** The instance the gate's calls run in. */
  readonly scope: StorageScope;
  /** Reports a state of a session whose stored value its schema refuses. */
  readonly stateRefused: (sessionId: string) => StateRefused;
  /**
   * Asks the app's `autoApprove` about a call: `false` for a throw or rejection, which it reports, and `undefined` when
   * the call's `signal` aborted first, so the gate asks again when it runs again.
   */
  check(...asked: Parameters<PiAutoApprove>): Promise<boolean | undefined>;
  /** Approves, as `auto`, a call `autoApprove` let run, in a commit of its own, which the gate does not wait for. */
  approve(
    conversationId: ConversationId,
    taskId: TaskId,
    call: { readonly toolCallId: string; readonly toolName: string },
  ): void;
}

/** Blocks a call whose decision is that it may not run: one an operator declined, or one no decision reached in time. */
function refusalOf(
  state: SignalState<{ approved: boolean; comment?: string }> | undefined,
): { block: string } | undefined {
  if (state?.kind === "expired") return { block: NO_DECISION_IN_TIME };
  return state?.value.approved === false ? { block: declinedText(state.value.comment) } : undefined;
}

/**
 * The result of a call the gate blocked, whose words are its own and not the harness's report of a blocked call. The
 * tool that made a nested call reads no output of an error, only its error diagnostics, so for a nested call the words
 * are a diagnostic.
 */
const blockedResult = (call: ToolHookCall, code: string, message: string): ToolExecutionResult => ({
  output: [{ type: "text", text: message }],
  isError: true,
  diagnostics: call.parent === undefined ? [] : [{ severity: "error", code, message }],
});

/**
 * What the model reads for a call it made that is past its run's `maxToolCalls` or `maxRunCost`, or `undefined` for a
 * call within them. A call that an operator was asked about or decided goes on.
 */
async function pastLimit(
  agent: AgentDefinition,
  call: ToolHookCall,
  api: HookApi,
  context: Context,
): Promise<string | undefined> {
  if (call.parent !== undefined || call.name === agent.answer?.name) return undefined;
  const sessions = (await api.snapshot(SessionsDoc, context))?.sessions ?? {};
  const { maxToolCalls, maxRunCost } = sessions[String(api.conversationId)] ?? {};
  if (maxToolCalls === undefined && maxRunCost === undefined) return undefined;
  if ((await api.memo<JsonObject>(GATE_ARGS, context)) !== undefined) return undefined;
  if ((await api.readSignal(ApprovalSignal, call.id, context)) !== undefined) return undefined;
  const { calls, replies, children, toolsCost } = await runUpTo(api, context, call.id, agent.answer?.name);
  if (maxToolCalls !== undefined && calls > maxToolCalls) return toolCallLimitText(maxToolCalls);
  if (maxRunCost === undefined) return undefined;
  const delegated = await sessionsSpent(
    api,
    children.flatMap((id) => withChildren(sessions, id)),
  );
  return repliesCost(replies) + toolsCost + delegated.total.cost >= maxRunCost ? RUN_COST_LIMIT_TEXT : undefined;
}

export function approvalGate(
  agent: AgentDefinition,
  toolOf: (name: string) => GatedTool,
  nestedTimeoutMs: number | undefined,
  auto?: GateAuto,
): HookRegistration {
  return hook(ToolTask, {
    async beforeTool(call, api, context) {
      const tool = toolOf(call.name);
      let state = await api.readSignal(ApprovalSignal, call.id, context);
      let refusal = refusalOf(state);
      if (refusal !== undefined) return refusal;
      const refused = await api.memo<string>(GATE_REFUSED, context);
      if (refused !== undefined) return { block: refused };
      const past = await pastLimit(agent, call, api, context);
      if (past !== undefined) return { block: await api.memo(GATE_REFUSED, past, context) };
      const asked = await api.memo<JsonObject>(GATE_ARGS, context);
      // SAFETY: pi-ai's JSON arguments differ from pi-durable's JSON only in typing their arrays readonly.
      let args = asked ?? (call.arguments as JsonObject);
      if (tool.check !== undefined) {
        let checked: Checked;
        try {
          checked = await checkedCall(tool.check, { ...call, arguments: args }, api, context);
        } catch (error) {
          if (context.abortSignal?.aborted === true) throw error;
          const reason = formatThrownValue(error);
          return { block: await api.memo(GATE_REFUSED, reason, context) };
        }
        // A decision may arrive while the check runs, and a declined call stays declined whatever the check answered.
        state = await api.readSignal(ApprovalSignal, call.id, context);
        refusal = refusalOf(state);
        if (refusal !== undefined) return refusal;
        // An answered call passes the gate, since its tool only hands back the answer.
        if (checked.answer !== null) return undefined;
        args = checked.args;
      }
      if (state !== undefined) {
        const model = asked === undefined ? await api.memo<JsonObject>(MODEL_ARGS, context) : undefined;
        return model === undefined || sameJson(model, args)
          ? { arguments: args }
          : { block: "The call's arguments changed after approval was asked for." };
      }
      const own = (await api.snapshot(SessionsDoc, context))?.sessions[String(api.conversationId)];
      const inputs = own?.inputRules === true ? await runRules(api, context, own.continued) : [];
      const gate = gateOf(agent, tool, own?.requiresApproval, inputs);
      if (gate === undefined) return tool.check === undefined ? undefined : { arguments: args };
      // No operator is asked about a call that its tool would refuse once approved.
      const invalid = tool.refusal?.(args);
      if (invalid !== undefined) return { block: await api.memo(GATE_REFUSED, invalid, context) };
      const held = await api.memo(GATE_ARGS, args, context);
      const signals = [ApprovalSignal.key(call.id)];
      if (gate === "policy" && auto !== undefined && tool.tier !== undefined) {
        await api.memo(GATE_CHECK, true, context);
        const toolCallId = await callIdIn(api, call.id, context);
        let approved = await api.memo<boolean>(GATE_AUTO, context);
        if (approved === undefined) {
          const metadata = own?.metadata;
          const verdict = await auto.check(
            {
              scope: auto.scope,
              sessionId: String(api.conversationId),
              // SAFETY: the runtime checked the metadata was a JSON object. A copy, so the app cannot change it.
              ...(metadata !== undefined && { metadata: JSON.parse(JSON.stringify(metadata)) as JsonObject }),
              toolCallId,
              toolName: call.name,
              tier: tool.tier,
              args: JSON.parse(JSON.stringify(held)) as JsonObject,
              ...(call.parent !== undefined && {
                parentToolCallId: await callIdIn(api, call.parent.callId, context),
              }),
              state: sessionState(api, context, auto.stateRefused(String(api.conversationId))),
              signal: operationSignal(context.abortSignal),
            },
            api,
            context,
          );
          // Cut off before it answered: the call waits, and the gate asks again when it runs again.
          if (verdict === undefined) return { sleep: { signals } };
          approved = await api.memo(GATE_AUTO, verdict, context);
        }
        if (approved) auto.approve(api.conversationId, api.taskId, { toolCallId, toolName: call.name });
      }
      if (call.parent === undefined || nestedTimeoutMs === undefined) return { sleep: { signals } };
      const until = await api.memo(GATE_UNTIL, api.now() + nestedTimeoutMs, context);
      return api.now() < until ? { sleep: { signals, until } } : { block: NO_DECISION_IN_TIME };
    },
    async afterTool(call, result, api, context) {
      const codes = result.diagnostics?.map(({ code }) => code) ?? [];
      // pi-durable refuses arguments the tool's parameters refuse before any hook, so such a call never met the gate.
      if (codes.includes("invalid_arguments")) {
        const past = await pastLimit(agent, call, api, context);
        return past === undefined ? undefined : blockedResult(call, "refused", past);
      }
      if (!codes.includes("blocked")) return undefined;
      const state = await api.readSignal(ApprovalSignal, call.id, context);
      if (state?.kind === "value" && !state.value.approved) {
        return blockedResult(call, "declined", declinedText(state.value.comment));
      }
      const refused = await api.memo<string>(GATE_REFUSED, context);
      if (refused !== undefined) return blockedResult(call, "refused", refused);
      if (state?.kind === "value" || call.parent === undefined) return undefined;
      const until = await api.memo<number>(GATE_UNTIL, context);
      if (until === undefined || api.now() < until) return undefined;
      return blockedResult(call, "no_decision", NO_DECISION_IN_TIME);
    },
  });
}

export async function decide(
  harness: Harness,
  conversationId: ConversationId,
  gated: (toolName: string) => boolean,
  decisions: readonly ApprovalDecision[],
): Promise<ApprovalOutcome[]> {
  const ids = new Set<string>();
  for (const { toolCallId } of decisions) {
    if (ids.has(toolCallId)) throw new TypeError(`Tool call ${toolCallId} is decided twice`);
    ids.add(toolCallId);
  }
  if (decisions.length === 0) return [];
  const [stored, calls] = await Promise.all([
    harness.snapshot(LiveDoc, conversationId, context),
    callsOf(harness, conversationId),
  ]);
  const live = stored && withUniqueCalls(stored);
  const slots = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])];
  /** The task of each call that waits, and `undefined` for a call that waits for no decision. */
  const tasks = decisions.map(
    ({ toolCallId }) =>
      slots.find(
        (slot) =>
          slot.callId === toolCallId &&
          ((slot.status === "sleeping" && calls[toolCallId] === undefined) ||
            (slot.status === "pending" && gated(slot.name))),
      )?.taskId,
  );
  return harness.commit(async (tx) => {
    const outcomes: ApprovalOutcome[] = [];
    const doc = await tx.doc(ApprovalsDoc, conversationId);
    // Read before any write, because a transaction reads no table after its first write.
    const asked = await Promise.all(tasks.map(async (task) => task && (await tx.task(task))?.memos?.[GATE_ARGS]));
    // The decisions as this commit finds them, since a call that waited in the snapshot may be decided and over by now.
    const decided = decisions.map(({ toolCallId }) => Object.hasOwn(doc.decisions, toolCallId));
    // All at once, because a delivery reads its task's table and then writes it.
    const deliveries = await Promise.all(
      decisions.map(({ toolCallId, approved, comment }, index) => {
        const task = tasks[index];
        if (task === undefined || decided[index]) return undefined;
        return tx.signal(task, ApprovalSignal, modelCallId(toolCallId), {
          approved,
          ...(comment !== undefined && { comment }),
        });
      }),
    );
    for (const [index, decision] of decisions.entries()) {
      const comment = decision.comment;
      if (decided[index]) {
        outcomes.push({ toolCallId: decision.toolCallId, outcome: "already_decided" });
        continue;
      }
      if (deliveries[index] !== "delivered") throw new ApprovalNotPendingError(decision.toolCallId);
      const args = asked[index];
      const stored: StoredDecision = {
        approved: decision.approved,
        ...(comment !== undefined && { comment }),
        ...(isObject(args) && { args }),
        at: Date.now(),
      };
      doc.decisions[decision.toolCallId] = stored;
      outcomes.push({ toolCallId: decision.toolCallId, outcome: "applied" });
    }
    return outcomes;
  }, context);
}

/**
 * Approves a call the app's `autoApprove` let run, as `auto`, in one commit: it delivers the approval to the call's
 * task, which the gate parks on, and records it with the arguments the gate memoized. A call that a decision reached
 * first keeps that decision.
 */
export async function approveAuto(
  harness: Harness,
  conversationId: ConversationId,
  taskId: TaskId,
  toolCallId: string,
): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(ApprovalsDoc, conversationId);
    // Read before any write, because a transaction reads no table after its first write.
    const args = (await tx.task(taskId))?.memos?.[GATE_ARGS];
    const delivered = await tx.signal(taskId, ApprovalSignal, modelCallId(toolCallId), { approved: true });
    if (delivered !== "delivered") return;
    doc.decisions[toolCallId] = {
      approved: true,
      ...(isObject(args) && { args }),
      auto: true,
      at: Date.now(),
    };
  }, context);
}

export async function decisionsOf(harness: Harness, conversationId: ConversationId): Promise<Decisions> {
  return (await harness.snapshot(ApprovalsDoc, conversationId, context))?.decisions ?? {};
}

/**
 * Who approved the call a tool runs, as its `api` names it: `operator` or `auto` for a call that waited for a decision,
 * and `undefined` for one that waited for none. It reads the stored decision, so a call that runs again after a restart
 * reads the same. An app extension's tool calls it in its `execute`, as the runtime does for the agent's own tools.
 */
export async function approvedBy(
  api: Pick<ToolExecutionApi, "conversationId" | "callId" | "snapshot">,
  context: Context,
): Promise<ApprovedBy | undefined> {
  const toolCallId = await callIdIn(api, api.callId, context);
  const decision = (await api.snapshot(ApprovalsDoc, api.conversationId, context))?.decisions[toolCallId];
  if (decision?.approved !== true) return undefined;
  return decision.auto === true ? "auto" : "operator";
}
