import type { Context } from "@earendil-works/chord/context";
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
  NextTaskState,
  SubmissionId,
  ToolRegistration,
  Tx,
} from "@earendil-works/pi-durable";

import { enabledTools, mergedChange } from "@chia1104/motoko-core";
import type { AgentDefinition, StoredInputChange, StoredToolSelection } from "@chia1104/motoko-core";

import { SessionsDoc } from "./sessions.ts";

// This is a type alias, not an interface, because the document must be a pi `JsonObject`, and only an alias has the
// implicit index signature that `JsonObject` takes.
// oxlint-disable-next-line typescript/consistent-type-definitions
type KeptChange = {
  model?: { provider: string; modelId: string };
  thinkingLevel?: ModelThinkingLevel | null;
  maxTurns?: number | null;
  tools?: StoredToolSelection | null;
};

/** The `configure` of each input that waits for a run to take it, by the input's submission. */
export const InputChangesDoc = defineDoc<{ changes: Record<string, KeptChange> }>({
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
 * Applies a change as `configure` applies it: to pi-durable's agent, and the tools selection to the session's record.
 * `tools` are the agent's own registrations.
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
    if (change.tools === undefined) return;
    const doc = await tx.doc(SessionsDoc);
    const record = doc.sessions[String(conversationId)];
    if (record === undefined) return;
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

/**
 * Applies the changes of the inputs a run takes, in the order submitted, and forgets those of inputs no run will take,
 * withdrawn or dropped. A run takes the inputs its start placed. `waiting` says the run going on makes no more model
 * requests, so the inputs that wait for the next run take theirs now. By default that holds while no run goes on and
 * while a run that answered wraps up.
 */
export async function applyDue(
  tx: Tx,
  conversationId: ConversationId,
  apply: ApplyChange,
  waiting?: boolean,
): Promise<void> {
  const kept = await tx.doc(InputChangesDoc, conversationId);
  const ids = Object.keys(kept.changes);
  if (ids.length === 0) return;
  const { run } = await tx.doc(LiveDoc, conversationId);
  const { items } = await tx.doc(InboxDoc, conversationId);
  const placed = new Set((run?.inputs ?? []).map(String));
  const queued = new Set(items.flatMap((item) => (item.mode === "write" ? [] : [String(item.id)])));
  const takesQueued = waiting ?? (run === undefined || run.afterRun !== undefined);
  const due = ids
    .filter((id) => placed.has(id) || (takesQueued && queued.has(id)))
    .toSorted((a, b) => Number(a) - Number(b));
  const changes = due.map((id) => kept.changes[id]);
  for (const id of ids) if (due.includes(id) || !queued.has(id)) delete kept.changes[id];
  // SAFETY: a kept change is the `StoredInputChange` the input's `submit` checked, as JSON.
  const merged = mergedChange(changes as StoredInputChange[]);
  if (merged !== undefined) await apply(tx, conversationId, merged);
}

/** Whether every call of the round is the agent's `answer` and ended well, which ends the run as its answer. */
async function answersRun(
  agent: AgentDefinition,
  api: HookApi,
  assistant: EntryId,
  results: readonly EntryId[],
  context: Context,
): Promise<boolean> {
  const answer = agent.answer?.name;
  if (answer === undefined) return false;
  const [reply] = (await api.entry(assistant, context))?.model ?? [];
  const calls = reply?.role === "assistant" ? reply.content.filter((part) => part.type === "toolCall") : [];
  if (calls.length === 0 || calls.length !== results.length || calls.some((call) => call.name !== answer)) return false;
  for (const id of results) {
    const [result] = (await api.entry(id, context))?.model ?? [];
    if (result?.role !== "toolResult" || result.isError) return false;
  }
  return true;
}

/**
 * The hooks that apply the changes of inputs at the end of the run going on, and the task they ask for to commit them
 * before pi-durable places those inputs. They ask at a final answer, and at a round of the agent's `answer`, which ends
 * the run too. A change a run's start placed without applying it, as an ask's start does, applies at the run's next
 * round or answer. A hook that asks for nothing leaves the run as it is.
 */
export function inputChanges(
  agent: AgentDefinition,
  apply: ApplyChange,
): { hooks: HookRegistration; extension: Extension } {
  const task = defineTask<{ waiting: boolean }, { phase: "apply" }, null>({
    name: "runtime.input-changes",
    version: 1,
    initial: () => ({ phase: "apply" }),
    phases: {
      apply: async ({ input }, runtime, ctx) => {
        await runtime.commit(async (tx): Promise<NextTaskState<{ phase: "apply" }, null>> => {
          await applyDue(tx, runtime.conversationId, apply, input.waiting);
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
      },
    },
    abort: async (_task, runtime, ctx) => {
      await runtime.commit(
        async (): Promise<NextTaskState<{ phase: "apply" }, null>> => ({
          status: "terminal",
          outcome: { status: "aborted" },
        }),
        ctx,
      );
    },
  });
  /** Whether a kept change waits for an input a run placed already, and for one still queued. */
  const pending = async (api: HookApi, ctx: Context) => {
    const kept = (await api.snapshot(InputChangesDoc, api.conversationId, ctx))?.changes ?? {};
    if (Object.keys(kept).length === 0) return undefined;
    const keeps = (id: SubmissionId) => Object.hasOwn(kept, String(id));
    const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
    const items = (await api.snapshot(InboxDoc, api.conversationId, ctx))?.items ?? [];
    return { placed: (live?.run?.inputs ?? []).some(keeps), queued: items.some((item) => keeps(item.id)) };
  };
  const hooks = hook(GenerationTask, {
    async onYield(_answer, api, ctx) {
      const due = await pending(api, ctx);
      if (due === undefined || (!due.placed && !due.queued)) return undefined;
      return { kind: "tasks", tasks: [hookTask(task, { waiting: true })] };
    },
    async afterTools(assistant, results, api, ctx) {
      const due = await pending(api, ctx);
      if (due === undefined) return undefined;
      const ends = due.queued && (await answersRun(agent, api, assistant, results, ctx));
      return ends || due.placed ? { tasks: [hookTask(task, { waiting: ends })] } : undefined;
    },
  });
  return { hooks, extension: defineExtension({ name: "runtime:input-changes", tasks: [task] }) };
}
