import {
  ApprovalNotPendingError,
  inputContext,
  inputRule,
  InvalidRequestError,
  mergedChange,
  ReplyNotPendingError,
  sameReplyToken,
  SessionBusyError,
  sessionModel,
  SessionOwnedError,
  storedBudget,
  storedInputChange,
  storedMetadata,
  storedRule,
} from "@chia1104/motoko-core";
import type {
  AbortResult,
  AgentDefinition,
  ApprovalDecision,
  ApprovalOutcome,
  CompactOptions,
  ContinueInput,
  ModelRef,
  ReplyInput,
  ReplyResult,
  SessionChange,
  SessionOptions,
  StoredImage,
  StoredInputChange,
  SubmitInput,
  SubmitResult,
  WithdrawResult,
} from "@chia1104/motoko-core";
import { titleOf } from "@chia1104/motoko-wire";
import type { WithdrawnInput } from "@chia1104/motoko-wire";

import { carriedRule } from "../log.ts";
import type { Entry } from "../log.ts";
import type { CompactionState, PendingReply, QueuedInput, SessionDoc, StoredSession } from "../store.ts";

import {
  compacting,
  ownSubmission,
  pick,
  shownInput,
  takeInputs,
  withChange,
  withCompaction,
  withoutQueue,
} from "./doc.ts";
import type { Build } from "./doc.ts";
import { TIMING } from "./engine.ts";

function refuseOwned({ id, doc }: StoredSession): void {
  if (doc.parent !== undefined) throw new SessionOwnedError(id);
}

/** The document of a new session of `agent`. Throws for options `createSession` refuses. */
export function created(
  agent: AgentDefinition,
  options: SessionOptions,
  defaultModel: ModelRef | undefined,
): SessionDoc {
  const change = storedInputChange(agent, options, defaultModel);
  const at = Date.now();
  const doc: SessionDoc = {
    createdAt: at,
    updatedAt: at,
    model: sessionModel(agent, options.model, defaultModel),
    providerSessionId: crypto.randomUUID(),
    ...(options.requiresApproval !== undefined && {
      requiresApproval: storedRule(agent.kind, agent.tiers, options.requiresApproval),
    }),
    ...(options.metadata !== undefined && { metadata: storedMetadata(options.metadata) }),
    ...(options.budget !== undefined && { budget: storedBudget(options.budget) }),
    head: 0,
    active: false,
    queue: [],
    submissions: {},
  };
  return withChange(doc, change);
}

/**
 * `delegated` says the input is a delegate's task for the child session its call owns. `images` are the input's images as
 * the session keeps them: by reference once the runtime put them in its image store.
 */
export function submitted(
  input: SubmitInput,
  delegated = false,
  images: readonly StoredImage[] = [],
  change?: StoredInputChange,
): Build<SubmitResult> {
  const { replyTo } = input;
  return ({ stored }) => {
    const { doc } = stored;
    if (!delegated) refuseOwned(stored);
    const known = ownSubmission(doc.submissions, input.requestId);
    if (known !== undefined) return { result: known, restart: true };
    if (doc.run !== undefined && input.whenBusy === "reject") throw new SessionBusyError(stored.id);
    const at = Date.now();
    const submissionId = crypto.randomUUID();
    const rule = inputRule(input);
    const context = inputContext(input);
    const queued: QueuedInput = {
      submissionId,
      text: input.text,
      ...(images.length > 0 && { images }),
      whenBusy: input.whenBusy === "steer" ? "steer" : "queue",
      at,
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.details !== undefined && { details: input.details }),
      ...(context.length > 0 && { context }),
      ...(rule !== undefined && { requiresApproval: rule }),
      ...(change !== undefined && { configure: change }),
      ...(replyTo !== undefined && { ask: true }),
    };
    let admitted: SessionDoc;
    let result: SubmitResult;
    if (replyTo !== undefined) {
      result = { submissionId };
      const reply: PendingReply = { requestId: input.requestId, submissionId, to: replyTo };
      admitted = {
        ...doc,
        replies: [...(doc.replies ?? []), reply],
        submissions: { ...doc.submissions, [input.requestId]: { ...result, ask: true } },
      };
    } else {
      const firstMessage = doc.firstMessage ?? titleOf(input.text);
      const title = doc.title ?? firstMessage;
      result = { submissionId, ...(title !== undefined && { title }) };
      admitted = {
        ...doc,
        updatedAt: at,
        ...(firstMessage !== undefined && { firstMessage }),
        submissions: { ...doc.submissions, [input.requestId]: result },
      };
    }
    if (doc.run !== undefined) return { result, change: { doc: { ...admitted, queue: [...doc.queue, queued] } } };
    const taken = takeInputs([...doc.queue, queued], "start");
    // A session waiting to deliver an ask's answer again is active already, and its driver sleeps until then.
    const started = withChange({ ...admitted, queue: taken.queue, active: true }, taken.change);
    return { result, change: { doc: started, entries: taken.entries }, restart: true };
  };
}

/** `change` is the continue's `configure`, which the run it starts takes after the changes of the inputs that join it. */
export function continued(input: ContinueInput, change?: StoredInputChange): Build<SubmitResult> {
  return async ({ stored, log }) => {
    const { doc } = stored;
    refuseOwned(stored);
    const known = ownSubmission(doc.submissions, input.requestId);
    if (known !== undefined) return { result: known, restart: true };
    if (doc.run !== undefined) throw new SessionBusyError(stored.id);
    const at = Date.now();
    const result = { submissionId: crypto.randomUUID() };
    const carried = carriedRule(await log());
    const rule = inputRule(input);
    const taken = takeInputs(doc.queue, "start");
    // The run starts at the continue's own entry, so `wait` finds it, and inputs a failed run left join it.
    const joining = taken.entries.map((entry) =>
      entry.type === "user" && entry.joined === undefined ? { ...entry, joined: "start" as const } : entry,
    );
    const started = {
      ...doc,
      updatedAt: at,
      queue: taken.queue,
      active: true,
      submissions: { ...doc.submissions, [input.requestId]: result },
    };
    return {
      result,
      change: {
        doc: withChange(started, mergedChange([taken.change, change])),
        entries: [
          {
            type: "continue",
            at,
            submissionId: result.submissionId,
            ...(rule !== undefined && { requiresApproval: rule }),
            ...(carried !== undefined && { carried }),
          },
          ...joining,
        ],
      },
      restart: true,
    };
  };
}

/** An input that left the queue before a run took it, as `withdraw` and `abort` hand it back. */
const takenBack = (input: QueuedInput): WithdrawnInput => ({
  ...shownInput(input),
  ...(input.images !== undefined && { images: [...input.images] }),
});

export function withdrawn(submissionId: string): Build<WithdrawResult> {
  return async ({ stored, log }) => {
    const { doc } = stored;
    refuseOwned(stored);
    const known = Object.values(doc.submissions).find((each) => each.submissionId === submissionId);
    if (known?.ask === true) {
      throw new InvalidRequestError(`Input ${submissionId} is an ask: its asker waits for its answer`);
    }
    const queued = doc.queue.find((input) => input.submissionId === submissionId);
    if (queued !== undefined) {
      return {
        result: { outcome: "withdrawn", input: takenBack(queued) },
        change: { doc: { ...doc, queue: doc.queue.filter((input) => input !== queued) } },
      };
    }
    const placed = (await log()).find(
      ({ entry }) => (entry.type === "user" || entry.type === "continue") && entry.submissionId === submissionId,
    );
    if (placed !== undefined) {
      return {
        result: { outcome: doc.run !== undefined && placed.seq >= doc.run ? "already_placed" : "settled" },
      };
    }
    if (known !== undefined) return { result: { outcome: "settled" } };
    throw new InvalidRequestError(`Submission ${submissionId} is not one of session ${stored.id}'s`);
  };
}

export function approved(decisions: readonly ApprovalDecision[]): Build<ApprovalOutcome[]> {
  return async ({ stored: { doc }, log }) => {
    const asked = new Set<string>();
    const decided = new Set<string>();
    for (const { seq, entry } of await log()) {
      if (entry.type === "ask" && doc.run !== undefined && seq > doc.run) asked.add(entry.toolCallId);
      if (entry.type === "decision") decided.add(entry.toolCallId);
    }
    const outcomes: ApprovalOutcome[] = [];
    const entries: Entry[] = [];
    for (const { toolCallId, approved, comment } of decisions) {
      if (decided.has(toolCallId)) {
        outcomes.push({ toolCallId, outcome: "already_decided" });
        continue;
      }
      if (!asked.has(toolCallId)) throw new ApprovalNotPendingError(toolCallId);
      decided.add(toolCallId);
      outcomes.push({ toolCallId, outcome: "applied" });
      entries.push({ type: "decision", toolCallId, approved, ...(comment !== undefined && { comment }) });
    }
    return entries.length > 0
      ? { result: outcomes, change: { doc: { ...doc, active: true }, entries } }
      : { result: outcomes, restart: true };
  };
}

export function replied(input: ReplyInput): Build<ReplyResult> {
  return async ({ stored: { doc }, log }) => {
    const entries = await log();
    const { toolCallId } = input;
    const at = entries.findLastIndex(({ entry }) => entry.type === "defer" && entry.toolCallId === toolCallId);
    const defer = entries[at]?.entry;
    if (defer?.type !== "defer" || !sameReplyToken(defer.token, input.token)) {
      throw new ReplyNotPendingError(toolCallId);
    }
    const later = (type: Entry["type"]) =>
      entries
        .slice(at + 1)
        .some(({ entry }) => entry.type === type && "toolCallId" in entry && entry.toolCallId === toolCallId);
    if (later("reply")) return { result: { outcome: "already_replied" }, restart: true };
    if (later("result") || Date.now() >= defer.until) throw new ReplyNotPendingError(toolCallId);
    const reply: Entry = { type: "reply", toolCallId, text: input.text, isError: input.isError ?? false };
    return {
      result: { outcome: "applied" },
      change: { doc: { ...doc, active: true }, entries: [reply] },
      restart: true,
    };
  };
}

/**
 * Marks the run for its next step to stop, and drops the queue. An idle session only drops its queue. The document keeps
 * the inputs taken but asks for `handedBack`, so a call whose driver's `start` failed loses none. A model request going
 * on has a while to end the run itself.
 */
export const aborted: Build<void> = ({ stored: { doc } }) => {
  const stops = doc.run !== undefined && doc.abort !== doc.run;
  if (!stops && doc.queue.length === 0) return { result: undefined, restart: true };
  const taken = doc.queue.filter((input) => input.ask !== true);
  const asks = taken.length < doc.queue.length;
  return {
    result: undefined,
    change: {
      doc: {
        ...withoutQueue(doc),
        ...(taken.length > 0 && { withdrawn: [...(doc.withdrawn ?? []), ...taken] }),
        ...(doc.run !== undefined && { abort: doc.run }),
        ...(stops &&
          doc.requesting !== undefined && {
            requesting: { ...doc.requesting, endsBy: Date.now() + TIMING.abortGraceMs },
          }),
        ...((doc.run !== undefined || asks) && { active: true }),
      },
    },
    restart: true,
  };
};

/** Takes the inputs `aborted` kept out of the document, so of the calls that abort a session, one hands each back. */
export const handedBack: Build<AbortResult> = ({ stored: { doc } }) => {
  const { withdrawn = [], ...rest } = doc;
  const result: AbortResult = { withdrawn: withdrawn.map(takenBack) };
  return withdrawn.length === 0 ? { result } : { result, change: { doc: rest } };
};

export function compactionStarted(options: CompactOptions): Build<void> {
  return ({ stored }) => {
    const { doc } = stored;
    refuseOwned(stored);
    if (compacting(doc)) return { result: undefined, restart: true };
    const compaction: CompactionState = {
      status: "running",
      id: crypto.randomUUID(),
      reason: "manual",
      ...(options.instructions !== undefined && { instructions: options.instructions }),
    };
    return {
      result: undefined,
      change: { doc: { ...withCompaction(doc, compaction), active: true } },
      restart: true,
    };
  };
}

/** Throws at once, before the session is read, for a change `configure` refuses. */
export function configured(
  agent: AgentDefinition,
  change: SessionChange,
  defaultModel: ModelRef | undefined,
): Build<void> {
  const stored = storedInputChange(agent, change, defaultModel);
  const rule =
    change.requiresApproval === undefined || change.requiresApproval === null
      ? change.requiresApproval
      : storedRule(agent.kind, agent.tiers, change.requiresApproval);
  const budget = change.budget === undefined || change.budget === null ? change.budget : storedBudget(change.budget);
  const metadata =
    change.metadata === undefined || change.metadata === null ? change.metadata : storedMetadata(change.metadata);
  return ({ stored: session }) => {
    refuseOwned(session);
    const { requiresApproval, metadata: held, budget: kept, ...rest } = withChange(session.doc, stored);
    const next = {
      requiresApproval: pick(rule, requiresApproval),
      metadata: pick(metadata, held),
      budget: pick(budget, kept),
    };
    return {
      result: undefined,
      change: {
        doc: {
          ...rest,
          ...(next.requiresApproval !== undefined && { requiresApproval: next.requiresApproval }),
          ...(next.metadata !== undefined && { metadata: next.metadata }),
          ...(next.budget !== undefined && { budget: next.budget }),
        },
      },
    };
  };
}

export function renamed(title: string | null): Build<void> {
  return ({ stored }) => {
    refuseOwned(stored);
    const { title: _title, ...rest } = stored.doc;
    const named = title === null ? undefined : titleOf(title);
    const doc = { ...rest, ...(named !== undefined && { title: named }) };
    return { result: undefined, change: { doc } };
  };
}
