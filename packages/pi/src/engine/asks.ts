import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, defineDoc, defineExtension, defineTask, SubmissionSettled } from "@earendil-works/pi-durable";
import type {
  Conversation,
  ConversationId,
  EntryId,
  Extension,
  Harness,
  NextTaskState,
  SubmissionId,
  Task,
  TaskId,
  TaskRuntime,
  Tx,
} from "@earendil-works/pi-durable";

import { backoffMs, DROPPED_ASK_ANSWER, REPLY_DEADLINE_PASSED } from "@chia1104/motoko-core";
import type { AgentDefinition, DeliverReply, ReplyRetry } from "@chia1104/motoko-core";
import type { ReplyAddress } from "@chia1104/motoko-wire";

import { answerOf } from "./answers.ts";
import type { SelectedContext } from "./extensions.ts";
import { contextSession, resolveInput } from "./inputs.ts";
import type { ResolvedInput } from "./inputs.ts";
import { SessionsDoc } from "./sessions.ts";

const context = BACKGROUND_CONTEXT;

/** A delivery that failed, or a reply that can never be sent. */
export interface ReplyFailure {
  readonly sessionId: string;
  readonly requestId: string;
  /** Where the reply goes, without its token. */
  readonly to: Omit<ReplyAddress, "token">;
  /** The delivery that failed, from 1; 0 when none was tried. */
  readonly attempt: number;
  /** The courier tries no more deliveries. */
  readonly gaveUp: boolean;
  readonly error: unknown;
}

export const AsksDoc = defineDoc<{ asks: Record<string, { taskId: TaskId }> }>({
  kind: "runtime.asks",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ asks: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

const SETTLED = "settled";

// These are type aliases, not interfaces, because a task's input and checkpoint must be pi `JsonValue`s.
// oxlint-disable-next-line typescript/consistent-type-definitions
type AskInput = { requestId: string; text: string; replyTo: ReplyAddress };
// oxlint-disable-next-line typescript/consistent-type-definitions
type CourierState =
  | { phase: "submit" }
  | { phase: "answer" }
  | { phase: "deliver"; reply: { text: string; isError: boolean }; attempt: number; since: number };

export type Courier = Task<AskInput, CourierState, null, object>;

interface CourierOptions {
  /** The agent of the asked sessions. */
  readonly agent: AgentDefinition;
  /** The context of the asked sessions' app extensions. */
  readonly contexts: () => readonly SelectedContext[];
  readonly deliver: DeliverReply | undefined;
  readonly retry: ReplyRetry;
  readonly failed: (failure: ReplyFailure) => void;
  /**
   * Readies the commit that admits an ask, before the admission, to apply the `configure` of the inputs the run it
   * starts takes, and of those a run took without applying it, through what it returns, after the admission.
   */
  readonly placed: (tx: Tx, conversationId: ConversationId) => Promise<() => Promise<void>>;
  /** Runs `work` with an asked session's events followed, so the run it starts there is followed from its start. */
  readonly whileFollowing: <T>(id: ConversationId, work: () => Promise<T>) => Promise<T>;
}

const draftDedupedByRequestId = (input: AskInput, courier: TaskId | undefined, { content, entry }: ResolvedInput) =>
  ({
    type: "input",
    content,
    requestId: input.requestId,
    ...(entry !== undefined && { entry }),
    ...(courier !== undefined && { notify: { taskId: courier, key: SETTLED } }),
  }) as const;

type CourierRuntime = TaskRuntime<AskInput, CourierState, null, object>;

/**
 * The ask with its session's context, which the courier resolves only when nothing admitted the ask yet: `ask` admits
 * it with its own resolution right after making the courier, so the courier resolves only when it runs first, such as
 * after a crash between the two.
 */
async function courierInput(
  runtime: CourierRuntime,
  contexts: readonly SelectedContext[],
  input: AskInput,
  ctx: Context,
) {
  const { conversationId } = runtime;
  const plain = { content: input.text, entry: undefined };
  if (contexts.length === 0) return plain;
  let known = false;
  // A commit that returns no state leaves the task's as it is.
  await runtime.commit(async (tx) => {
    known = (await tx.submissionByRequest(conversationId, input.requestId)) !== undefined;
    return undefined;
  }, ctx);
  if (known) return plain;
  const metadata = (await runtime.snapshot(SessionsDoc, ctx))?.sessions[String(conversationId)]?.metadata;
  const session = contextSession(String(conversationId), metadata);
  return resolveInput(contexts, { session, text: input.text, steer: false });
}

const addressOf = ({ token: _token, ...to }: ReplyAddress) => to;

async function forget(tx: Tx, conversationId: ConversationId, requestId: string) {
  delete (await tx.doc(AsksDoc, conversationId)).asks[requestId];
}

const finish = (runtime: CourierRuntime, requestId: string, ctx: Context) =>
  runtime.commit(async (tx): Promise<NextTaskState<CourierState, null>> => {
    await forget(tx, runtime.conversationId, requestId);
    return { status: "terminal", outcome: { status: "completed", result: null } };
  }, ctx);

export function askCourier({ agent, contexts, deliver, retry, failed, placed, whileFollowing }: CourierOptions): {
  courier: Courier;
  extension: Extension;
} {
  const courier: Courier = defineTask<AskInput, CourierState, null>({
    name: "runtime.ask",
    version: 1,
    initial: () => ({ phase: "submit" }),
    phases: {
      submit: async (task, runtime, ctx) => {
        const { conversationId } = runtime;
        // SAFETY: a task's own conversation outlives it.
        const conversation = (await runtime.conversation(conversationId, ctx))!;
        const resolved = await courierInput(runtime, contexts(), task.input, ctx);
        let firstSubmittedWithoutReplyAddress = false;
        const admit = async (tx: Tx): Promise<NextTaskState<CourierState, null>> => {
          const existing = await tx.submissionByRequest(conversationId, task.input.requestId);
          if (existing !== undefined && (existing.notify?.taskId !== task.id || existing.notify.key !== SETTLED)) {
            firstSubmittedWithoutReplyAddress = true;
            await forget(tx, conversationId, task.input.requestId);
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }
          const applyPlaced = await placed(tx, conversationId);
          await conversation.admit(tx, draftDedupedByRequestId(task.input, task.id, resolved));
          await applyPlaced();
          return { status: "sleeping", signals: [SubmissionSettled.key(SETTLED)], checkpoint: { phase: "answer" } };
        };
        await whileFollowing(conversationId, () => runtime.commit(admit, ctx));
        if (!firstSubmittedWithoutReplyAddress) return;
        failed({
          sessionId: String(conversationId),
          requestId: task.input.requestId,
          to: addressOf(task.input.replyTo),
          attempt: 0,
          gaveUp: true,
          error: new Error(`Request ${task.input.requestId} was submitted without a reply address first`),
        });
      },
      answer: async (task, runtime, ctx) => {
        const settled = await runtime.readSignal(SubmissionSettled, SETTLED, ctx);
        const read = (id: EntryId) => runtime.entry(AssistantEntry, id, ctx);
        const answer =
          settled?.kind === "value"
            ? await answerOf(agent, settled.value, read, "The asked agent", runtime)
            : DROPPED_ASK_ANSWER;
        const reply = { text: answer.text, isError: answer.isError };
        await runtime.commit(
          () => ({ status: "running", checkpoint: { phase: "deliver", reply, attempt: 1, since: runtime.now() } }),
          ctx,
        );
      },
      deliver: async (task, runtime, ctx) => {
        const { requestId, replyTo } = task.input;
        const { reply, attempt, since } = task.state.checkpoint;
        const sessionId = String(runtime.conversationId);
        // A try that runs later than `giveUpMs` after the first, after a late wake or a restart, is not made.
        if (attempt > 1 && runtime.now() - since > retry.giveUpMs) {
          const error = new Error(REPLY_DEADLINE_PASSED);
          failed({ sessionId, requestId, to: addressOf(replyTo), attempt: attempt - 1, gaveUp: true, error });
          await finish(runtime, requestId, ctx);
          return;
        }
        try {
          if (deliver === undefined) throw new Error("This runtime has no `deliverReply`");
          await deliver({ to: replyTo, ...reply }, runtime.signal);
        } catch (error) {
          // The instance is closing, and this phase runs again once it reopens.
          if (runtime.signal.aborted) throw error;
          // It gives up when its next try would come later than `giveUpMs` after its first.
          const until = runtime.now() + backoffMs(retry, attempt - 1);
          const gaveUp = until - since > retry.giveUpMs;
          failed({ sessionId, requestId, to: addressOf(replyTo), attempt, gaveUp, error });
          if (gaveUp) {
            await finish(runtime, requestId, ctx);
            return;
          }
          await runtime.commit(
            () => ({ status: "sleeping", until, checkpoint: { phase: "deliver", reply, attempt: attempt + 1, since } }),
            ctx,
          );
          return;
        }
        await finish(runtime, requestId, ctx);
      },
    },
    abort: (task, runtime, ctx) =>
      runtime.commit(async (tx): Promise<NextTaskState<CourierState, null>> => {
        await forget(tx, runtime.conversationId, task.input.requestId);
        return { status: "terminal", outcome: { status: "aborted" } };
      }, ctx),
  });
  return { courier, extension: defineExtension({ name: "runtime:asks", tasks: [courier] }) };
}

/**
 * Admits an ask, after the courier that delivers its answer. `placed` readies the commit that admits it to apply the
 * `configure` of the inputs the run it starts takes, as a failed run's waiting inputs, and of those a run took without
 * applying it.
 */
export async function ask(
  harness: Harness,
  conversation: Conversation,
  courier: Courier,
  input: AskInput,
  resolved: ResolvedInput,
  placed: (tx: Tx) => Promise<() => Promise<void>>,
): Promise<SubmissionId> {
  const { id } = conversation;
  const taskId = await harness.commit(async (tx): Promise<TaskId | undefined> => {
    const asks = await tx.doc(AsksDoc, id);
    const known = asks.asks[input.requestId];
    if (known !== undefined) return known.taskId;
    if ((await tx.submissionByRequest(id, input.requestId)) !== undefined) return undefined;
    const created = await tx.createTask(courier, input, {
      ownership: { kind: "conversation" },
      conversationId: id,
      background: true,
    });
    asks.asks[input.requestId] = { taskId: created };
    return created;
  }, context);
  return harness.commit(async (tx) => {
    const applyPlaced = await placed(tx);
    const id = await conversation.admit(tx, draftDedupedByRequestId(input, taskId, resolved));
    await applyPlaced();
    return id;
  }, context);
}
