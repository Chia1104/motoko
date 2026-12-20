import {
  ApprovalNotPendingError,
  inputRule,
  InvalidRequestError,
  mergedChange,
  ReplyNotPendingError,
  sameReplyToken,
  SessionBusyError,
  sessionModel,
  SessionOwnedError,
  storedBudget,
  storedRule,
  storedTools,
  submittedImages,
} from "@chia1104/motoko-core";
import type {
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

import { carriedRule } from "../log.ts";
import type { Entry } from "../log.ts";
import type { CompactionState, PendingReply, QueuedInput, SessionDoc, StoredSession } from "../store.ts";

import { compacting, ownSubmission, takeInputs, withChange, withCompaction, withoutQueue } from "./doc.ts";
import type { Build } from "./doc.ts";

function refuseOwned({ id, doc }: StoredSession): void {
  if (doc.parent !== undefined) throw new SessionOwnedError(id);
}

function checkMaxTurns(value: unknown): asserts value is number {
  if (!(Number.isInteger(value) && (value as number) >= 1)) {
    throw new RangeError(`\`maxTurns\` must be an integer of 1 or more, got ${String(value)}`);
  }
}

export const tiersOf = (agent: AgentDefinition) => new Set(agent.tools.map((tool) => tool.tier));

/** The document of a new session of `agent`. Throws for options `createSession` refuses. */
export function created(
  agent: AgentDefinition,
  options: SessionOptions,
  defaultModel: ModelRef | undefined,
): SessionDoc {
  if (options.maxTurns !== undefined) checkMaxTurns(options.maxTurns);
  const tiers = tiersOf(agent);
  const at = Date.now();
  return {
    createdAt: at,
    updatedAt: at,
    model: sessionModel(agent, options.model, defaultModel),
    providerSessionId: crypto.randomUUID(),
    ...(options.thinkingLevel !== undefined && { thinkingLevel: options.thinkingLevel }),
    ...(options.maxTurns !== undefined && { maxTurns: options.maxTurns }),
    ...(options.tools !== undefined && { tools: storedTools(agent, options.tools) }),
    ...(options.requiresApproval !== undefined && {
      requiresApproval: storedRule(agent.kind, tiers, options.requiresApproval),
    }),
    ...(options.metadata !== undefined && { metadata: options.metadata }),
    ...(options.budget !== undefined && { budget: storedBudget(options.budget) }),
    head: 0,
    active: false,
    queue: [],
    submissions: {},
  };
}

/**
 * `delegated` says the input is a delegate's task for the child session its call owns. `images` are the input's images as
 * the session keeps them: by reference once the runtime put them in its image store.
 */
export function submitted(
  input: SubmitInput,
  delegated = false,
  images: readonly StoredImage[] = submittedImages(input),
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
    const queued: QueuedInput = {
      submissionId,
      text: input.text,
      ...(images.length > 0 && { images }),
      whenBusy: input.whenBusy === "steer" ? "steer" : "queue",
      at,
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.details !== undefined && { details: input.details }),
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

export function withdrawn(submissionId: string): Build<WithdrawResult> {
  return async ({ stored, log }) => {
    const { doc } = stored;
    refuseOwned(stored);
    const asked = (input: { readonly submissionId: string; readonly ask?: true }) =>
      input.submissionId === submissionId && input.ask === true;
    const known = Object.values(doc.submissions).find((each) => each.submissionId === submissionId);
    // An ask admitted before its submission kept that it is one is known by its input.
    if (
      (known !== undefined && asked(known)) ||
      doc.queue.some(asked) ||
      (await log()).some(({ entry }) => entry.type === "user" && asked(entry))
    ) {
      throw new InvalidRequestError(`Input ${submissionId} is an ask: its asker waits for its answer`);
    }
    if (doc.queue.some((input) => input.submissionId === submissionId)) {
      return {
        result: { outcome: "withdrawn" },
        change: { doc: { ...doc, queue: doc.queue.filter((input) => input.submissionId !== submissionId) } },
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

/** Marks the run for its next step to stop, and drops the queue. An idle session only drops its queue. */
export const aborted: Build<void> = ({ stored: { doc } }) => {
  const asks = doc.queue.some((input) => input.ask === true);
  if (doc.run === undefined) {
    if (doc.queue.length === 0) return { result: undefined };
    const change = { doc: { ...withoutQueue(doc), ...(asks && { active: true }) } };
    return { result: undefined, change, restart: asks };
  }
  if (doc.abort === doc.run && doc.queue.length === 0) return { result: undefined, restart: true };
  return {
    result: undefined,
    change: { doc: { ...withoutQueue(doc), abort: doc.run, active: true } },
    restart: true,
  };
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
  const tiers = tiersOf(agent);
  if (change.maxTurns !== undefined && change.maxTurns !== null) checkMaxTurns(change.maxTurns);
  const tools = change.tools === undefined || change.tools === null ? change.tools : storedTools(agent, change.tools);
  const rule =
    change.requiresApproval === undefined || change.requiresApproval === null
      ? change.requiresApproval
      : storedRule(agent.kind, tiers, change.requiresApproval);
  const model = change.model === undefined ? undefined : sessionModel(agent, change.model, defaultModel);
  const budget = change.budget === undefined || change.budget === null ? change.budget : storedBudget(change.budget);
  return ({ stored }) => {
    refuseOwned(stored);
    const { thinkingLevel, maxTurns, tools: current, requiresApproval, metadata, budget: kept, ...rest } = stored.doc;
    const pick = <T>(value: T | null | undefined, kept: T | undefined) =>
      value === null ? undefined : (value ?? kept);
    const next = {
      thinkingLevel: pick(change.thinkingLevel, thinkingLevel),
      maxTurns: pick(change.maxTurns, maxTurns),
      tools: pick(tools, current),
      requiresApproval: pick(rule, requiresApproval),
      metadata: pick(change.metadata, metadata),
      budget: pick(budget, kept),
    };
    return {
      result: undefined,
      change: {
        doc: {
          ...rest,
          ...(model !== undefined && { model }),
          ...(next.thinkingLevel !== undefined && { thinkingLevel: next.thinkingLevel }),
          ...(next.maxTurns !== undefined && { maxTurns: next.maxTurns }),
          ...(next.tools !== undefined && { tools: next.tools }),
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
