import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage, Tool } from "@earendil-works/pi-ai";

import {
  backoffMs,
  endsAnswered,
  holdsImageRefs,
  instructionsOf,
  repliesCost,
  REPLY_DEADLINE_PASSED,
  SUMMARY_SYSTEM_PROMPT,
  sumSpent,
} from "@chia1104/motoko-core";
import type { AgentDefinition, ModelRef, RunAnswer } from "@chia1104/motoko-core";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { contextTokens, planCompaction, summaryOf, summaryPrompt } from "../compaction.ts";
import type { AdvanceResult, SessionRef } from "../driver.ts";
import { callsAt, callsOf, callsPast, clip, endOf, messagesOf, nextStep, runSoFar, systemChange } from "../log.ts";
import type { AssistantEntry, Entry, LoggedEntry, Step } from "../log.ts";
import type { CompactionState, PendingReply, SessionDoc } from "../store.ts";

import {
  budgetStop,
  CALL_ENDED,
  compacting,
  cutOffResult,
  ended,
  familySpent,
  nextReply,
  resultEntry,
  spend,
  stateStart,
  takeInputs,
  timeLimit,
  withCompaction,
  withoutQueue,
  withoutRequest,
  withReplies,
  withRequest,
} from "./doc.ts";
import type { Change, Ending, RunningCompaction } from "./doc.ts";
import { CONTINUE, DONE } from "./engine.ts";
import type { Engine } from "./engine.ts";
import { providerSessions } from "./provider-sessions.ts";
import { callTools, cancel } from "./tools.ts";

/** Takes the session's next step and commits it. See `DurableRuntime.advance`. */
export async function advance(engine: Engine, ref: SessionRef): Promise<AdvanceResult> {
  const { next, delivery } = await takeStep(engine, ref);
  if (next.kind === "park" || next.kind === "done") renotifyReaders(engine, ref);
  if (delivery === undefined || next.kind === "continue") return next;
  const ms = Math.max(delivery - Date.now(), 0);
  return next.kind === "sleep" && next.ms <= ms ? next : { kind: "sleep", ms };
}

const renotifyReaders = (engine: Engine, ref: SessionRef) => engine.publish(ref, { type: "changed" });

/** One step, and when the next delivery of an ask's answer is due, if one waits to be tried again. */
async function takeStep(
  engine: Engine,
  ref: SessionRef,
): Promise<{ readonly next: AdvanceResult; readonly delivery?: number | undefined }> {
  engine.checkOpen(ref.scope);
  const stored = await engine.store.read(ref.scope, ref.sessionId);
  if (stored === undefined) {
    // A session deleted on another worker frees what pi-ai keeps for it here at its next step.
    providerSessions.deleted(engine, ref);
    return { next: DONE };
  }
  const { doc } = stored;
  const agent = engine.agentOf(ref.scope, doc);
  const state = await engine.entries(ref, doc, stateStart(doc));
  const step = nextStep(state);
  if (doc.abort !== undefined) {
    // A step whose request the abort stopped ends the run with the partial reply, which this one does not have.
    const grace = doc.abort === doc.run ? (doc.requesting?.endsBy ?? 0) - Date.now() : 0;
    if (grace > 0) return { next: { kind: "sleep", ms: grace } };
    const open = step.kind === "tools" ? step.calls : [];
    if (doc.abort === doc.run) await cancel(engine, ref, agent, open);
    await engine.commitAt(ref, doc.head, (fresh) => {
      if (fresh.abort !== fresh.run) {
        const { abort: _abort, ...rest } = fresh;
        return { doc: rest };
      }
      const stopped = open.map((call) => cutOffResult(call, CALL_ENDED.stopped));
      const held = fresh.compaction?.status === "running" && fresh.compaction.holds?.run === fresh.run;
      return ended(held ? withCompaction(fresh, undefined) : fresh, { reason: "aborted", code: "aborted" }, stopped);
    });
    return { next: CONTINUE };
  }
  const reply = nextReply(agent, doc, state);
  if (reply !== undefined && "answer" in reply) {
    return { next: await deliver(engine, ref, reply.pending, reply.answer) };
  }
  const delivery = reply?.at;
  const context = () => engine.entries(ref, doc, doc.context ?? 1);
  if (doc.compaction?.status === "running") {
    return { next: await compact(engine, ref, doc, await context(), doc.compaction), delivery };
  }
  switch (step.kind) {
    case "idle":
      return { next: delivery === undefined ? await idle(engine, ref, doc) : DONE, delivery };
    case "model":
      return { next: await ask(engine, ref, agent, doc, state, await context(), step), delivery };
    case "tools": {
      const past = callsPast(state, step.run, step.limits, agent.answer?.name);
      return { next: await callTools(engine, ref, agent, doc, step, past), delivery };
    }
  }
}

/**
 * Delivers an ask's answer to its asker. A failed delivery is tried again later, with the backoff `replyRetry` gives,
 * until its next try would come later than `giveUpMs` after its first. A try whose step comes later than that, after a
 * slow driver or a restart, is not made.
 */
async function deliver(
  engine: Engine,
  ref: SessionRef,
  pending: PendingReply,
  answer: RunAnswer,
): Promise<AdvanceResult> {
  const delivery = engine.replyRetry;
  const tried = Date.now();
  const late = pending.failed !== undefined && tried - pending.failed.since > delivery.giveUpMs;
  let failure: { readonly error: unknown } | undefined;
  if (late) {
    failure = { error: new Error(REPLY_DEADLINE_PASSED) };
  } else {
    const work = engine.work(ref, undefined);
    try {
      const deliver = engine.options.deliverReply;
      if (deliver === undefined) throw new Error("This runtime has no `deliverReply`");
      await deliver({ to: pending.to, ...answer }, work.signal);
    } catch (error) {
      if (work.signal.aborted) return CONTINUE;
      failure = { error };
    } finally {
      work.end();
      engine.checkOpen(ref.scope);
    }
  }
  const attempts = (pending.failed?.attempts ?? 0) + (late ? 0 : 1);
  const since = pending.failed?.since ?? tried;
  // It gives up when its next try would come later than `giveUpMs` after its first.
  const at = Date.now() + backoffMs(delivery, attempts - 1);
  const gaveUp = failure !== undefined && (late || at - since > delivery.giveUpMs);
  if (failure !== undefined) {
    const { token: _token, ...to } = pending.to;
    const { requestId } = pending;
    engine.report({ ...ref, kind: "reply_failed", requestId, to, attempt: attempts, gaveUp, ...failure });
  }
  await engine.commitWith(ref, (fresh) => {
    const replies = fresh.replies ?? [];
    const index = replies.findIndex(({ requestId }) => requestId === pending.requestId);
    if (index === -1) return undefined;
    if (failure === undefined || gaveUp) return { doc: withReplies(fresh, replies.toSpliced(index, 1)) };
    // The answer is kept with the ask, so the steps until it is delivered need not read back to its run.
    const failed = { ...replies[index]!, answer, failed: { attempts, at, since } };
    return { doc: withReplies(fresh, replies.with(index, failed)) };
  });
  return CONTINUE;
}

/** Stops the driver of a session with nothing left to do, after starting its parent's, which may wait for it. */
async function idle(engine: Engine, ref: SessionRef, doc: SessionDoc): Promise<AdvanceResult> {
  if (!doc.active) return DONE;
  if (doc.parent !== undefined) await engine.start({ scope: ref.scope, sessionId: doc.parent.sessionId });
  const parked = await engine.commitAt(ref, doc.head, (fresh) =>
    compacting(fresh) ? undefined : { doc: { ...fresh, active: false } },
  );
  return parked ? DONE : CONTINUE;
}

/**
 * Whether run `run` of the session cost `limit`, its `maxRunCost`, by its replies in `log`, its `newest` one, and what
 * the child sessions of its earlier calls spent with their own. It lists the scope's sessions only for a run that has
 * such children and whose replies alone are under the limit.
 */
async function reachedCost(
  engine: Engine,
  ref: SessionRef,
  log: readonly LoggedEntry[],
  run: number,
  newest: AssistantMessage,
  limit: number | undefined,
): Promise<boolean> {
  if (limit === undefined) return false;
  const { replies, children } = runSoFar(log, run);
  const cost = repliesCost([...replies.map(({ message }) => message), newest]);
  if (cost >= limit || children.length === 0) return cost >= limit;
  const sessions = await engine.store.list(ref.scope);
  return cost + sumSpent(children.map((id) => familySpent(sessions, id))).total.cost >= limit;
}

const turns = (count: number) => `${count} turn${count === 1 ? "" : "s"}`;

/**
 * The step of a run whose next move is the model's: it ends the run at a limit or, before its first request, at a spent
 * budget, takes a steer that waits, starts a compaction for a context that is too long, or asks the model once and
 * commits its message. `state` holds the run's entries, and `log` those the model reads.
 */
async function ask(
  engine: Engine,
  ref: SessionRef,
  agent: AgentDefinition,
  doc: SessionDoc,
  state: readonly LoggedEntry[],
  log: readonly LoggedEntry[],
  step: Extract<Step, { kind: "model" }>,
): Promise<AdvanceResult> {
  const end = async (ending: Ending) => {
    await engine.commitAt(ref, doc.head, (fresh) => ended(fresh, ending));
    return CONTINUE;
  };
  if (step.afterTools && endsAnswered(agent, messagesOf(log))) return end({ reason: "done" });
  if (step.afterTools && doc.maxTurns !== undefined && step.rounds >= doc.maxTurns) {
    return end({ reason: "error", code: "turn_limit", error: turns(doc.maxTurns) });
  }
  const time = engine.timeLeft(ref, doc);
  if (time !== undefined && time.left <= 0) return end(timeLimit(time.limit));
  if (step.afterTools && !step.steeredThisRound && doc.queue.some((input) => input.whenBusy === "steer")) {
    await engine.commitAt(ref, doc.head, (fresh) => {
      const { entries, queue } = takeInputs(fresh.queue, "round");
      return entries.length === 0 ? undefined : { doc: { ...fresh, queue }, entries };
    });
    return CONTINUE;
  }
  const offered = engine.offeredOf(agent, doc);
  const tools = offered.map((tool): Tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.jsonSchema.offered,
  }));
  // Only what changed in the instructions and tools is sent, after what the model read before, so the request keeps the
  // previous one's cached prefix.
  const system = systemChange(log, instructionsOf(agent), tools, Date.now());
  const context = system === undefined ? log : [...log, { seq: doc.head + 1, entry: system }];
  // The system entry goes in with the reply of the request that sent it, so a request sent again sends it again.
  const sent = (reply: AssistantEntry): Entry[] => (system === undefined ? [reply] : [system, reply]);
  const messages = messagesOf(context);
  // A context that ends in an answer, a reply or a round of the agent's `answer`, has nothing to answer.
  const last = messages.findLast((message) => message.role !== "system");
  const answered = (last?.role ?? "assistant") === "assistant" || endsAnswered(agent, messages);
  if (step.continued && !step.afterTools && answered) {
    return end({ reason: "error", code: "nothing_to_answer" });
  }
  // A run a budget stops drops the inputs queued behind it too, as an abort does: no later run would take them.
  const budgeted = !step.afterTools && doc.budget !== undefined;
  const stopped = budgeted ? budgetStop(doc, await engine.store.list(ref.scope), ref.sessionId) : undefined;
  if (stopped !== undefined) {
    await engine.commitAt(ref, doc.head, (fresh) => ended(withoutQueue(fresh), stopped));
    return CONTINUE;
  }
  if (doc.retry !== undefined && doc.retry.at > Date.now()) return { kind: "sleep", ms: doc.retry.at - Date.now() };
  const found = await engine.modelFor(ref, doc);
  // A runtime that closed while `modelsFor` ran sends nothing and commits nothing more.
  engine.checkOpen(ref.scope);
  if ("unavailable" in found) return end({ reason: "error", code: "model_error", error: clip(found.unavailable) });
  if ("missing" in found) {
    const { provider, modelId } = found.missing;
    return end({ reason: "error", code: "no_model", error: `No model ${provider}/${modelId}` });
  }
  const { models, model } = found;
  const { compaction } = engine;
  if (
    compaction.enabled &&
    model.contextWindow > 0 &&
    contextTokens(context) > model.contextWindow - compaction.reserveTokens &&
    planCompaction(log, compaction.keepRecentTokens) !== undefined
  ) {
    await engine.commitAt(ref, doc.head, (fresh) => ({ doc: startCompaction(fresh, "threshold", { run: step.run }) }));
    return CONTINUE;
  }
  const { providerSessionId } = doc;
  const level = engine.thinkingLevel(doc);
  const work = engine.work(ref, step.run);
  work.limit(time);
  const returned = providerSessions.sending(engine, ref, providerSessionId);
  let message: AssistantMessage | undefined;
  let requested = false;
  try {
    // The images are read within the work, so an abort, a delete, the runtime's close or the time limit stops a read
    // that hangs, before any request is sent.
    const request = await engine.resolveImages(ref, messages, work.signal);
    if (holdsImageRefs(messages)) {
      // An abort, a delete, or another worker's end of the run, that came while the images were read may not have
      // reached the watch, which reads the session on a notice: the session is read again, so such a run sends
      // nothing, and a read that fails throws the step for its driver to call again.
      await work.recheck();
      work.signal.throwIfAborted();
    }
    // A shared mark says all a mark can, so a step cut off again and again, which finds it, commits no more of them.
    if (doc.requesting?.shared !== true) {
      const marked = await engine.commitAt(ref, doc.head, (fresh) =>
        fresh.abort === undefined ? { doc: withRequest(fresh) } : undefined,
      );
      if (!marked) return CONTINUE;
    }
    requested = true;
    const stream = models.streamSimple(
      model,
      { messages: request },
      {
        signal: work.signal,
        sessionId: providerSessionId,
        ...(level !== "off" && { reasoning: level }),
      },
    );
    const messageId = `stream-${doc.head + 1}`;
    const live = (event: MotokoEvent) => engine.publish(ref, { type: "live", head: doc.head, event });
    for await (const event of stream) {
      if (event.type === "start") live({ type: "assistant:start", messageId });
      else if (event.type === "text_delta" || event.type === "thinking_delta") {
        const channel = event.type === "text_delta" ? "text" : "thinking";
        live({ type: "assistant:delta", messageId, channel, delta: event.delta });
      }
    }
    message = await stream.result();
  } catch (error) {
    if (!work.signal.aborted) throw error;
  } finally {
    returned();
    work.end();
  }
  if (message === undefined) {
    // Stopped before the model answered: a read of the images that hung, or a stream that threw as it was aborted.
    engine.checkOpen(ref.scope);
    if (time !== undefined && work.timedOut()) return end(timeLimit(time.limit));
    // It has no reply for the run's end, so the next step need not wait for it.
    if (requested) {
      await engine.commitAt(ref, doc.head, (fresh) =>
        fresh.requesting === undefined || fresh.requesting.shared === true ? undefined : { doc: withoutRequest(fresh) },
      );
    }
    return CONTINUE;
  }
  const spent = work.spent();
  engine.meter(ref, "reply", message);
  engine.checkOpen(ref.scope);
  if (time !== undefined && work.timedOut()) {
    const entries = sent({ type: "assistant", message });
    const stopped = callsAt(doc.head + entries.length, message).map((call) =>
      resultEntry(call.id, call.name, "aborted", CALL_ENDED.timedOut),
    );
    await engine.commitAt(ref, doc.head, (fresh) =>
      ended(spend(fresh, 0, message), timeLimit(time.limit), [...entries, ...stopped]),
    );
    return CONTINUE;
  }
  const attempt = (doc.retry?.attempt ?? 0) + 1;
  const { stopReason, errorMessage, provider, model: modelId } = message;
  // Commits what comes of the response, then reports a request its provider failed, unless another step's commit came
  // first. With `goesOn`, the run sends another request, which an abort that came meanwhile stops.
  const commit = async (goesOn: boolean, build: (fresh: SessionDoc) => Change | Promise<Change>) => {
    let stopped = false;
    const stored = await engine.commitAt(ref, doc.head, (fresh) => {
      stopped = fresh.abort !== undefined;
      return build(fresh);
    });
    if (!stored || stopReason !== "error") return;
    const error = errorMessage ?? "The model request failed";
    const gaveUp = !goesOn || stopped;
    engine.report({
      ...ref,
      kind: "request_failed",
      purpose: "reply",
      model: { provider, modelId },
      error,
      attempt,
      gaveUp,
    });
  };
  const overflow = stopReason === "error" && isContextOverflow(message);
  if (overflow && engine.compaction.enabled && planCompaction(log, engine.compaction.keepRecentTokens) !== undefined) {
    const holds = { run: step.run, overflow: clip(errorMessage ?? "Context overflow") };
    await commit(true, (fresh) => ({
      doc: startCompaction(spend(fresh, spent, message), "overflow", holds),
      entries: sent({ type: "assistant", message }),
    }));
    return CONTINUE;
  }
  const retryable = stopReason === "error" && !overflow && isRetryableAssistantError(message);
  const ms = retryable ? engine.retryDelay(attempt) : undefined;
  if (ms !== undefined) {
    const error = clip(errorMessage ?? "The model request failed");
    await commit(true, (fresh) => ({
      doc: { ...withoutRequest(spend(fresh, spent, message)), retry: { attempt, at: Date.now() + ms, error } },
    }));
    return { kind: "sleep", ms };
  }
  const ending = endOf(message);
  // As in pi-durable, one call of a sequential tool the request offered makes the whole round run in call order.
  const sequential = callsOf(message).some(
    (call) => offered.find((tool) => tool.name === call.name)?.executionMode === "sequential",
  );
  await commit(false, async (fresh) =>
    ending === undefined
      ? {
          doc: spend(fresh, spent, message),
          entries: sent({
            type: "assistant",
            message,
            ...(sequential && { sequential }),
            ...(fresh.maxToolCalls !== undefined && { maxToolCalls: fresh.maxToolCalls }),
            ...((await reachedCost(engine, ref, state, step.run, message, fresh.maxRunCost)) && { overCost: true }),
          }),
        }
      : ended(spend(fresh, 0, message), ending, sent({ type: "assistant", message })),
  );
  return CONTINUE;
}

const startCompaction = (
  doc: SessionDoc,
  reason: "threshold" | "overflow",
  holds: NonNullable<RunningCompaction["holds"]>,
): SessionDoc => withCompaction(doc, { status: "running", id: crypto.randomUUID(), reason, holds });

/** Why a compaction has no summary: its request failed or was never sent, or its answer is no summary. */
interface FailedSummary {
  readonly model: ModelRef;
  readonly error: string;
}

/**
 * The step of a session that compacts: it asks the model once for a summary of the messages its plan leaves out, and
 * commits the summary, a retry or the failure. A run that waits for a compaction that fails ends with an error.
 */
async function compact(
  engine: Engine,
  ref: SessionRef,
  doc: SessionDoc,
  log: readonly LoggedEntry[],
  compaction: RunningCompaction,
): Promise<AdvanceResult> {
  const { holds } = compaction;
  const attempt = (compaction.retry?.attempt ?? 0) + 1;
  // The summary request's response, whose usage the commit that settles the compaction adds to what the session spent.
  let response: AssistantMessage | undefined;
  // Commits how the compaction goes on or ends, then reports the request that `failed`, if one did, unless the
  // compaction ended meanwhile. An abort that came meanwhile stops the retry of one that its run waits for.
  const settle = async (
    state: CompactionState | undefined,
    { entries = [], held, failed }: { entries?: Entry[]; held?: string | undefined; failed?: FailedSummary } = {},
  ) => {
    let gaveUp = false;
    const stored = await engine.commitWith(ref, (fresh) => {
      if (fresh.compaction?.status !== "running" || fresh.compaction.id !== compaction.id) return undefined;
      gaveUp = state?.status !== "running" || (holds !== undefined && fresh.abort !== undefined);
      const doc = withCompaction(spend(fresh, 0, response), state);
      return held !== undefined && fresh.run === holds?.run
        ? ended(doc, { reason: "error", code: "model_error", error: clip(held) })
        : { doc, entries };
    });
    if (stored && failed !== undefined) {
      engine.report({ ...ref, kind: "request_failed", purpose: "compaction", ...failed, attempt, gaveUp });
    }
    return CONTINUE;
  };
  const fail = (error: string, failed?: FailedSummary) =>
    settle(
      { status: "failed", error: clip(error) },
      { held: holds && (holds.overflow ?? `Compaction failed: ${error}`), ...(failed !== undefined && { failed }) },
    );
  const plan = planCompaction(log, engine.compaction.keepRecentTokens);
  if (plan === undefined) return settle(undefined, { held: holds?.overflow });
  if (compaction.retry !== undefined && compaction.retry.at > Date.now()) {
    return { kind: "sleep", ms: compaction.retry.at - Date.now() };
  }
  const found = await engine.modelFor(ref, doc);
  engine.checkOpen(ref.scope);
  if ("unavailable" in found) return fail(found.unavailable);
  if ("missing" in found) {
    const { provider, modelId } = found.missing;
    const error = `Model ${provider}/${modelId} is not available`;
    return fail(error, { model: { provider, modelId }, error });
  }
  const { models, model } = found;
  const { providerSessionId } = doc;
  const level = engine.thinkingLevel(doc);
  const work = engine.work(ref, doc.run);
  const returned = providerSessions.sending(engine, ref, providerSessionId);
  let message: AssistantMessage;
  try {
    message = await models.completeSimple(
      model,
      { systemPrompt: SUMMARY_SYSTEM_PROMPT, messages: [summaryPrompt(plan.messages, compaction.instructions)] },
      {
        signal: work.signal,
        // `reserveTokens` may be 0 or 1, and a request asks for 1 token or more.
        maxTokens: Math.min(
          Math.max(1, Math.floor(0.8 * engine.compaction.reserveTokens)),
          model.maxTokens > 0 ? model.maxTokens : Infinity,
        ),
        // The session's id with caching off, as pi-durable's summary request, so that a provider that honours it keeps
        // nothing of the summary in place of the session's conversation.
        sessionId: providerSessionId,
        cacheRetention: "none",
        ...(level !== "off" && { reasoning: level }),
      },
    );
  } finally {
    returned();
    work.end();
  }
  engine.meter(ref, "compaction", message);
  response = message;
  engine.checkOpen(ref.scope);
  if (work.signal.aborted) {
    // No commit settles a compaction stopped mid-request, so this one records what its request spent.
    await engine.commitWith(ref, (fresh) => ({ doc: spend(fresh, 0, message) }));
    return CONTINUE;
  }
  const outcome = summaryOf(message);
  if ("summary" in outcome) {
    const { summary } = outcome;
    const { reason } = compaction;
    return settle(undefined, {
      entries: [{ type: "compaction", summary, firstKept: plan.firstKept, reason, at: Date.now() }],
    });
  }
  const ms = outcome.retryable ? engine.retryDelay(attempt) : undefined;
  const failed = {
    model: { provider: message.provider, modelId: message.model },
    error: message.errorMessage ?? outcome.error,
  };
  if (ms === undefined) return fail(outcome.error, failed);
  await settle({ ...compaction, retry: { attempt, at: Date.now() + ms } }, { failed });
  return { kind: "sleep", ms };
}
