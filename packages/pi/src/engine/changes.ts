import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  LiveDoc,
} from "@earendil-works/pi-durable";
import type {
  AgentChange,
  ConversationId,
  EntryId,
  Extension,
  HookApi,
  HookRegistration,
  InboxItem,
  NextTaskState,
  QueueMode,
  SubmissionId,
  ToolRegistration,
  Tx,
  UserInput,
  YieldDecision,
} from "@earendil-works/pi-durable";

import { enabledTools, endsAnswered, mergedChange } from "@chia1104/motoko-core";
import type { AgentDefinition, StoredInputChange, StoredToolSelection } from "@chia1104/motoko-core";

import type { OnYieldWrapper } from "./extensions.ts";
import { SessionsDoc } from "./sessions.ts";

type KeptChange = {
  model?: { provider: string; modelId: string };
  thinkingLevel?: ModelThinkingLevel | null;
  maxTurns?: number | null;
  maxToolCalls?: number | null;
  maxRunCost?: number | null;
  tools?: StoredToolSelection | null;
};

/** The `configure` of each input that waits for a run to take it, by the input's submission. */
const InputChangesDoc = defineDoc<{ changes: Record<string, KeptChange> }>({
  kind: "runtime.input-changes",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ changes: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/**
 * The change to pi-durable's agent that leaves a session the tools of its agent's that its selection enables now, or
 * `null` all of them. It removes the agent's other tools by name, so the tools of app extensions stay. The agent's
 * `answer` is no tool a selection names, and stays.
 */
export function toolsChangeOf(
  tools: ReadonlyMap<string, ToolRegistration>,
  agent: AgentDefinition,
  selection: StoredToolSelection | null,
): Pick<AgentChange, "tools"> {
  if (selection === null) return { tools: null };
  const enabled = new Set([
    ...enabledTools(agent, selection),
    ...(agent.answer === undefined ? [] : [agent.answer.name]),
  ]);
  return { tools: { remove: [...tools.values()].filter((tool) => !enabled.has(tool.name)) } };
}

/** What applies an input's change to the session, in the commit `tx`. */
export type ApplyChange = (tx: Tx, conversationId: ConversationId, change: StoredInputChange) => Promise<void>;

/**
 * Applies a change as `configure` applies it: to pi-durable's agent, and the tools selection and the limits of a run
 * that Motoko's gate holds it to to the session's record. `tools` are the agent's own registrations.
 */
export function applyChangeOf(agent: AgentDefinition, tools: () => ReadonlyMap<string, ToolRegistration>): ApplyChange {
  return async (tx, conversationId, change) => {
    const agentChange: AgentChange = {
      ...(change.model !== undefined && { model: change.model }),
      ...(change.thinkingLevel !== undefined && { thinkingLevel: change.thinkingLevel }),
      ...(change.maxTurns !== undefined && { maxTurns: change.maxTurns }),
      ...(change.tools !== undefined && toolsChangeOf(tools(), agent, change.tools)),
    };
    if (Object.keys(agentChange).length > 0) await configure(tx, conversationId, agentChange);
    if (change.tools === undefined && change.maxToolCalls === undefined && change.maxRunCost === undefined) return;
    const doc = await tx.doc(SessionsDoc);
    const record = doc.sessions[String(conversationId)];
    if (record === undefined) return;
    for (const name of ["maxToolCalls", "maxRunCost"] as const) {
      const limit = change[name];
      if (limit === null) delete record[name];
      else if (limit !== undefined) record[name] = limit;
    }
    if (change.tools === undefined) return;
    if (change.tools === null) delete record.tools;
    else record.tools = change.tools;
    if (record.tools !== undefined) doc.agentTools = [...tools().keys()];
  };
}

/** Keeps an input's change until a run takes it, in the commit that admits the input. */
export async function keepChange(
  tx: Tx,
  conversationId: ConversationId,
  submissionId: SubmissionId,
  change: StoredInputChange,
): Promise<void> {
  (await tx.doc(InputChangesDoc, conversationId)).changes[String(submissionId)] = change;
}

/** The follow-ups a run's final boundary places next, as pi-durable's `applyBoundary` picks them by `followUpMode`. */
function nextPlaced(items: readonly InboxItem[], mode: QueueMode): string[] {
  const followUps = items.flatMap((item) => (item.mode === "followUp" ? [String(item.id)] : []));
  return mode === "all" ? followUps : followUps.slice(0, 1);
}

/**
 * Sorts out the kept changes of inputs that neither the run going on holds nor the inbox, by their submissions: it
 * forgets those of inputs withdrawn or dropped before a run took them, and gives those of inputs a run took without
 * applying them, such as a run that failed before any round. A transaction reads no table after its first write, so it
 * comes before any.
 */
async function takenBefore(
  tx: Tx,
  conversationId: ConversationId,
  kept: { changes: Record<string, KeptChange> },
): Promise<Set<string>> {
  const ids = Object.keys(kept.changes);
  if (ids.length === 0) return new Set();
  const { run } = await tx.doc(LiveDoc, conversationId);
  const { items } = await tx.doc(InboxDoc, conversationId);
  const held = new Set([...(run?.inputs ?? []), ...items.map((item) => item.id)].map(String));
  const gone = ids.filter((id) => !held.has(id));
  // SAFETY: a kept change's key is the id of the submission that admitted its input.
  const records = await Promise.all(gone.map((id) => tx.submission(Number(id) as SubmissionId)));
  const taken = new Set(gone.filter((_, index) => records[index]?.entry !== undefined));
  for (const id of gone) if (!taken.has(id)) delete kept.changes[id];
  return taken;
}

/**
 * Readies a commit that admits an input, such as one to a session no run holds, to apply the changes of the inputs the
 * run going on took, of those a run took before without applying them, and of `next`, those the run's final boundary
 * places next, in the order submitted. It reads their submissions, so it comes before the commit's admission, and what
 * it returns applies the changes after it.
 */
export async function placedChanges(
  tx: Tx,
  conversationId: ConversationId,
  apply: ApplyChange,
  next: readonly string[] = [],
): Promise<() => Promise<void>> {
  const kept = await tx.doc(InputChangesDoc, conversationId);
  const taken = await takenBefore(tx, conversationId, kept);
  return async () => {
    const { run } = await tx.doc(LiveDoc, conversationId);
    const placed = new Set([...(run?.inputs ?? []).map(String), ...taken, ...next]);
    const due = Object.keys(kept.changes)
      .filter((id) => placed.has(id))
      .toSorted((a, b) => Number(a) - Number(b));
    // SAFETY: a kept change is the `StoredInputChange` the input's `submit` checked, as JSON.
    const merged = mergedChange(due.map((id) => kept.changes[id]) as StoredInputChange[]);
    for (const id of due) delete kept.changes[id];
    if (merged !== undefined) await apply(tx, conversationId, merged);
  };
}

/** Whether every call of the round is the agent's `answer` and ended well, which ends the run as its answer. */
async function answersRun(
  agent: AgentDefinition,
  api: HookApi,
  assistant: EntryId,
  results: readonly EntryId[],
  context: Context,
): Promise<boolean> {
  if (agent.answer === undefined) return false;
  const round = await Promise.all([assistant, ...results].map((id) => api.entry(id, context)));
  const messages = round.flatMap((entry) => entry?.model ?? []);
  return endsAnswered(agent, messages);
}

/** The hooks that apply the changes of inputs at the end of the run going on, and what they need. */
export interface InputChanges {
  /** The agent's own hooks. */
  readonly hooks: HookRegistration;
  /** The task they ask for. */
  readonly extension: Extension;
  /**
   * An app extension's `onYield` handler, wrapped so that a decision of its, which keeps the runtime's own hook from
   * being asked, still applies the changes the run's end owes.
   */
  readonly wrapOnYield: OnYieldWrapper;
}

/**
 * The hooks that apply the changes of inputs at the end of the run going on, through a task whose commit applies them
 * before pi-durable places the inputs. The agent's `onYield` hook asks at a final answer, and its `afterTools` hook at
 * a round of its `answer`, which ends the run too. pi-durable asks only the first `onYield` hook with a decision, and
 * an app extension's comes before the agent's, so `wrapOnYield` adds the task to a decision of the app's, or hands an
 * app's continuation to pi-durable through it. At any round or answer, the hooks also ask for the changes of inputs a
 * run took without applying them, such as one placed in the moment after the hooks of the run before were asked. A
 * hook that asks for nothing leaves the run as it is.
 */
export function inputChanges(agent: AgentDefinition, apply: ApplyChange, mode: () => QueueMode): InputChanges {
  // `continue` is the continuation of an app's `onYield` hook, which the task hands back for pi-durable to take or not.
  const task = defineTask<{ boundary: boolean; continue?: JsonValue }, { phase: "apply" }, YieldDecision | null>({
    name: "runtime.input-changes",
    version: 1,
    initial: () => ({ phase: "apply" }),
    phases: {
      apply: async ({ input }, runtime, ctx) => {
        await runtime.commit(async (tx): Promise<NextTaskState<{ phase: "apply" }, YieldDecision | null>> => {
          const { items } = await tx.doc(InboxDoc, runtime.conversationId);
          const next = input.boundary ? nextPlaced(items, mode()) : [];
          const applyPlaced = await placedChanges(tx, runtime.conversationId, apply, next);
          await applyPlaced();
          // SAFETY: `continue` is the `UserInput` an app's `onYield` decided, as JSON, and pi-durable checks it again.
          const result = input.continue === undefined ? null : { continue: input.continue as UserInput };
          return { status: "terminal", outcome: { status: "completed", result } };
        }, ctx);
      },
    },
    abort: async (_task, runtime, ctx) => {
      await runtime.commit(
        async (): Promise<NextTaskState<{ phase: "apply" }, YieldDecision | null>> => ({
          status: "terminal",
          outcome: { status: "aborted" },
        }),
        ctx,
      );
    },
  });
  /**
   * Whether a hook at the end of a round or a run owes changes: of inputs out of the queue, which a run took or
   * no run will, and with `boundary` of the inputs the run's final boundary places next.
   */
  const owed = async (api: HookApi, boundary: boolean, ctx: Context): Promise<boolean> => {
    const kept = (await api.snapshot(InputChangesDoc, api.conversationId, ctx))?.changes ?? {};
    const ids = Object.keys(kept);
    if (ids.length === 0) return false;
    const items = (await api.snapshot(InboxDoc, api.conversationId, ctx))?.items ?? [];
    const queued = new Set(items.map((item) => String(item.id)));
    const next = new Set(boundary ? nextPlaced(items, mode()) : []);
    return ids.some((id) => next.has(id) || !queued.has(id));
  };
  const applying = (boundary: boolean, continuation?: UserInput) =>
    // SAFETY: a `UserInput` is a user message's content, which is JSON.
    hookTask(task, { boundary, ...(continuation !== undefined && { continue: continuation as JsonValue }) });
  const hooks = hook(GenerationTask, {
    async onYield(_answer, api, ctx) {
      return (await owed(api, true, ctx)) ? { kind: "tasks", tasks: [applying(true)] } : undefined;
    },
    async afterTools(assistant, results, api, ctx) {
      const ends = await answersRun(agent, api, assistant, results, ctx);
      return (await owed(api, ends, ctx)) ? { tasks: [applying(ends)] } : undefined;
    },
  });
  const wrapOnYield: OnYieldWrapper = (handler) => async (answer, api, ctx) => {
    const decision = await handler(answer, api, ctx);
    if (decision === undefined || !(await owed(api, true, ctx))) return decision;
    if (decision.kind === "tasks") return { kind: "tasks", tasks: [...decision.tasks, applying(true)] };
    // The task hands the continuation back, and pi-durable takes it in the commit after the task, as the inbox is then.
    return { kind: "tasks", tasks: [applying(true, decision.continue)] };
  };
  return { hooks, extension: defineExtension({ name: "runtime:input-changes", tasks: [task] }), wrapOnYield };
}
