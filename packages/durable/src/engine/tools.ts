import { formatThrownValue } from "@earendil-works/pi-ai";
import type { ToolCall } from "@earendil-works/pi-ai";

import {
  callRequestId,
  changedState,
  declinedText,
  finishDelegate,
  gateOf,
  isGated,
  newReplyToken,
  omitOfferedNulls,
  PortsUnavailableError,
  resultImages,
  SessionNotFoundError,
  startDelegate,
  stateReader,
  storeImages,
  toolState,
  validated,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  ApprovedBy,
  AppToolDefinition,
  DeferredContext,
  DeferredDefinition,
  DelegateContext,
  DelegateDefinition,
  Image,
  JsonObject,
  StateUpdate,
  ToolResult,
} from "@chia1104/motoko-core";
import type { MotokoEventOf, StoredImage } from "@chia1104/motoko-wire";

import type { AdvanceResult, SessionRef } from "../driver.ts";
import { answerOf } from "../log.ts";
import type { DecisionEntry, DeferEntry, Entry, OpenCall, ResultEntry, Step } from "../log.ts";
import type { SessionDoc } from "../store.ts";

import { aborted, submitted } from "./calls.ts";
import { CALL_ENDED, compacting, cutOffResult, ended, ownSubmission, resultEntry, spend, timeLimit } from "./doc.ts";
import { CONTINUE, PARK, TIMING } from "./engine.ts";
import type { Engine, TimeLeft } from "./engine.ts";

/** How a call ended: its text, then the images its tool made, which its result keeps in that order. */
type Outcome = Pick<ResultEntry, "status" | "details"> & {
  readonly text: string;
  readonly images?: readonly StoredImage[];
};

/** What a tool returned, as its call's outcome, its images not in the image store yet. */
type Returned = Omit<Outcome, "images"> & { readonly images: readonly Image[] };

const returned = (name: string, result: ToolResult): Returned => ({
  status: result.isError === true ? "error" : "ok",
  text: result.text,
  images: resultImages(name, result.images),
  ...(result.details !== undefined && { details: result.details }),
});

/** The outcome with its images in the image store, if the runtime has one. */
async function withStoredImages(engine: Engine, ref: SessionRef, outcome: Returned): Promise<Outcome> {
  if (engine.images === undefined || outcome.images.length === 0) return outcome;
  try {
    return { ...outcome, images: await storeImages(engine.images, ref.scope, ref.sessionId, outcome.images) };
  } catch (error) {
    // The tool ran already, so its call ends with an error the model reads instead of running again.
    return { status: "error", text: formatThrownValue(error) };
  }
}

type Finish = (status: ResultEntry["status"], text: string) => Promise<AdvanceResult>;

/** Who approved a call, by its decision in the log: `undefined` for a call that waited for none. */
const approvedBy = (decision: DecisionEntry | undefined): ApprovedBy | undefined =>
  decision?.approved === true ? (decision.auto === true ? "auto" : "operator") : undefined;

/**
 * Whether the app's `autoApprove` lets a call the session's rule or the agent's policy gates run without an operator:
 * `false` without one, and for one that throws or rejects, which is reported as `auto_approve_failed`. `undefined` when
 * the run stopped or the runtime closed while it was asked, which leaves the call for a later step.
 */
async function autoApproved(
  engine: Engine,
  ref: SessionRef,
  run: number,
  doc: SessionDoc,
  call: ToolCall,
  tier: string,
): Promise<boolean | undefined> {
  const { autoApprove } = engine.options;
  if (autoApprove === undefined) return false;
  const work = engine.work(ref, run);
  try {
    const approved = await autoApprove({
      scope: ref.scope,
      sessionId: ref.sessionId,
      ...(doc.metadata !== undefined && { metadata: doc.metadata }),
      toolCallId: call.id,
      toolName: call.name,
      tier,
      // SAFETY: a call's arguments are the JSON object the model wrote.
      args: call.arguments as JsonObject,
      state: stateReader(() => doc.state, engine.stateRefused(ref)),
      signal: work.signal,
    });
    return work.signal.aborted ? undefined : approved === true;
  } catch (error) {
    if (work.signal.aborted) return undefined;
    engine.report({ ...ref, kind: "auto_approve_failed", toolCallId: call.id, error });
    return false;
  } finally {
    work.end();
  }
}

/**
 * What a tool's `check` says of a call: the outcome that ends the call, or none for a call that goes on, with the time
 * it took of the run's limit. It is `stopped` when the run stopped, its time ran out or the runtime closed meanwhile.
 */
async function checked(
  engine: Engine,
  ref: SessionRef,
  run: number,
  doc: SessionDoc,
  tool: AppToolDefinition,
  call: ToolCall,
  args: unknown,
  time: TimeLeft | undefined,
): Promise<
  | { readonly outcome: Returned | undefined; readonly spent: number }
  | { readonly stopped: true; readonly timedOut: boolean }
> {
  const work = engine.work(ref, run);
  work.limit(time);
  let outcome: Returned | undefined;
  try {
    const ports = await engine.portsOf(ref, call, work.signal);
    work.signal.throwIfAborted();
    const { scope, sessionId } = ref;
    const state = stateReader(() => doc.state, engine.stateRefused(ref));
    const result = await tool.check!(args, {
      ports,
      signal: work.signal,
      scope,
      sessionId,
      toolCallId: call.id,
      state,
    });
    outcome = result && returned(tool.name, result);
  } catch (error) {
    outcome = { status: "error", text: formatThrownValue(error), images: [] };
  } finally {
    work.end();
    engine.checkOpen(ref.scope);
  }
  if (work.signal.aborted) return { stopped: true, timedOut: work.timedOut() };
  return { outcome, spent: work.spent() };
}

/**
 * The step of a run whose model called tools: it takes one open call one move on. It has the call's tool `check` it,
 * parks the run at a call that waits for a decision, ends a call that cannot run or was declined, runs an app tool's
 * call to its result, or hands a deferred tool's or a delegate's call on to `deferred` or `delegate`. `past` holds the
 * calls past a limit of the run, each with what the model reads of it, which end without running.
 */
export async function callTools(
  engine: Engine,
  ref: SessionRef,
  agent: AgentDefinition,
  doc: SessionDoc,
  { run, sequential, calls, inputs }: Extract<Step, { kind: "tools" }>,
  past: ReadonlyMap<string, string>,
): Promise<AdvanceResult> {
  const time = engine.timeLeft(ref, doc);
  if (time !== undefined && time.left <= 0) return timeUp(engine, ref, agent, doc.head, calls, time.limit);
  const offered = new Map(engine.offeredOf(agent, doc).map((tool) => [tool.name, tool]));
  const gated = ({ call, asked, defer, delegate }: OpenCall) =>
    asked ||
    (defer === undefined &&
      delegate === undefined &&
      !past.has(call.id) &&
      offered.has(call.name) &&
      isGated(agent, offered.get(call.name)!, doc.requiresApproval, inputs));
  // A sequential round takes its calls in call order, so no call passes one that waits for a decision. A parallel
  // round runs the calls that need no decision first.
  const next = (sequential ? undefined : calls.find((call) => !gated(call))) ?? calls[0]!;
  const { call } = next;
  const finish = async (
    at: number,
    status: ResultEntry["status"],
    text: string,
    { details, images }: Pick<Outcome, "details" | "images"> = {},
    spent = 0,
    updates: readonly StateUpdate[] = [],
  ) => {
    await engine.commitAt(ref, at, (fresh) => {
      const doc = spend(fresh, spent);
      const result = resultEntry(call.id, call.name, status, text, details, images);
      // An abort adds no entry, and its notice may not have reached the call before it ended.
      if (updates.length === 0 || fresh.abort !== undefined) return { doc, entries: [result] };
      try {
        const changed = changedState(fresh.state, updates, engine.stateRefused(ref));
        return { doc: { ...doc, state: { ...fresh.state, ...changed } }, entries: [result] };
      } catch (error) {
        // The tool ran already, so its call ends with an error the model reads instead of running again.
        return { doc, entries: [resultEntry(call.id, call.name, "error", formatThrownValue(error))] };
      }
    });
    return CONTINUE;
  };
  const tool = offered.get(call.name);
  if (tool === undefined || (next.delegate !== undefined && tool.kind !== "delegate")) {
    // The child sessions of a delegate that went away stop with its call. A deferred tool's `cancel` is for a call that
    // is stopped, and a reply may be what woke this one.
    if (next.delegate !== undefined) await cancel(engine, ref, agent, [next]);
    return finish(doc.head, "error", `Tool \`${call.name}\` is not available in this session`);
  }
  const limited = past.get(call.id);
  if (limited !== undefined) return finish(doc.head, "error", limited);
  // pi-ai gives `{}` for arguments that are no JSON object, which a tool of no required parameter would take.
  const parsed =
    call.argumentsError === undefined
      ? validated(tool.parameters, omitOfferedNulls(tool.jsonSchema.schema, call.arguments))
      : { success: false as const, error: `Invalid arguments for tool \`${call.name}\`: ${call.argumentsError}` };
  const { asked, decision, claimed, defer, delegate: started } = next;
  const unjudged = !asked && !claimed && decision === undefined && defer === undefined && started === undefined;
  if (unjudged && !parsed.success) return finish(doc.head, "error", parsed.error);
  // A deploy may bring the check to a call that was asked about already, which is checked once it is approved.
  const goesOn = !asked || decision?.approved === true;
  if (tool.kind === "app" && tool.check !== undefined && !next.checked && !claimed && goesOn && parsed.success) {
    const said = await checked(engine, ref, run, doc, tool, call, parsed.data, time);
    if ("stopped" in said) {
      return time !== undefined && said.timedOut ? timeUp(engine, ref, agent, doc.head, calls, time.limit) : CONTINUE;
    }
    if (said.outcome !== undefined) {
      const kept = await withStoredImages(engine, ref, said.outcome);
      return finish(doc.head, kept.status, kept.text, kept, said.spent);
    }
    // An entry of its own, as the gate may leave the call for a later step, which checks it no more.
    await engine.commitAt(ref, doc.head, (fresh) =>
      fresh.abort === undefined
        ? { doc: spend(fresh, said.spent), entries: [{ type: "check", toolCallId: call.id }] }
        : undefined,
    );
    return CONTINUE;
  }
  if (gated(next)) {
    if (next.decision === undefined) {
      if (!next.asked) {
        const approved =
          gateOf(agent, tool, doc.requiresApproval, inputs) === "policy"
            ? await autoApproved(engine, ref, run, doc, call, tool.tier)
            : false;
        if (approved === undefined) return CONTINUE;
        if (approved) {
          await engine.commitAt(ref, doc.head, (fresh) =>
            fresh.abort === undefined
              ? { doc: fresh, entries: [{ type: "decision", toolCallId: call.id, approved: true, auto: true }] }
              : undefined,
          );
          return CONTINUE;
        }
        const parked = await engine.commitAt(ref, doc.head, (fresh) =>
          fresh.abort === undefined && !compacting(fresh)
            ? {
                doc: { ...fresh, active: false },
                entries: [
                  { type: "ask", toolCallId: call.id, toolName: call.name, tier: tool.tier, args: call.arguments },
                ],
              }
            : undefined,
        );
        return parked ? PARK : CONTINUE;
      }
      if (!doc.active) return PARK;
      const parked = await engine.commitAt(ref, doc.head, (fresh) =>
        fresh.abort === undefined && !compacting(fresh) ? { doc: { ...fresh, active: false } } : undefined,
      );
      return parked ? PARK : CONTINUE;
    }
    if (!next.decision.approved) return finish(doc.head, "error", declinedText(next.decision.comment));
  }
  if (!parsed.success) {
    // A deploy may change the parameters of a delegate whose child sessions still work.
    await cancel(engine, ref, agent, [next]);
    return finish(doc.head, "error", parsed.error);
  }
  // The agent's `answer` runs no app code and takes no ports. A round of it alone ends the run.
  if (tool === agent.answer) return finish(doc.head, "ok", "Answered.");
  if (tool.kind === "deferred") {
    return deferred(engine, ref, run, next, tool, parsed.data, doc.head, (status, text) =>
      finish(doc.head, status, text),
    );
  }
  if (tool.kind === "delegate") {
    return delegate(engine, ref, {
      doc,
      run,
      open: next,
      tool,
      args: parsed.data,
      time,
      stopped: async (timedOut) =>
        time !== undefined && timedOut ? timeUp(engine, ref, agent, doc.head, calls, time.limit) : CONTINUE,
      finish: (outcome, spent) => finish(doc.head, outcome.status, outcome.text, outcome, spent),
    });
  }
  let at = doc.head;
  const unsafe = tool.replay === "unsafe";
  if (unsafe && next.claimed) return finish(at, "aborted", CALL_ENDED.interrupted);
  // The work watches the session before an unsafe call is claimed, so a live channel that fails to subscribe throws
  // the step before the claim, and the call runs when the step is called again.
  const work = engine.work(ref, run);
  let outcome: Returned | undefined;
  let pace: ReturnType<typeof setTimeout> | undefined;
  // A session's calls run one at a time, so its states are as they were when the step read it.
  const { state, end } = toolState(() => doc.state, engine.stateRefused(ref));
  try {
    if (unsafe) {
      // The claim reads the session as it commits, so an abort that came before it, which adds no entry and whose
      // notice may not have reached the watch, leaves the call unclaimed, and so does the runtime's close.
      const claimed = await engine.commitAt(ref, at, (fresh) =>
        work.signal.aborted || fresh.abort !== undefined
          ? undefined
          : { doc: fresh, entries: [{ type: "claim", toolCallId: call.id }] },
      );
      if (!claimed) return CONTINUE;
      at += 1;
      // An abort or a delete that came while the claim was written may not have reached the watch, which read the
      // session before the claim: the session is read again, so such a call does not run. Nor does one whose log moved
      // on, as another worker that ended the call moves it, since the call's result commits at `at` only. A read that
      // fails throws the step, and the call ends as cut off after it started.
      try {
        await work.recheck(at);
      } catch (error) {
        if (!work.signal.aborted) throw error;
      }
      if (work.signal.aborted) return CONTINUE;
    }
    // The run's time limit counts the call from here, so a claim slow to commit spends none of it, nor its read.
    work.limit(time);
    try {
      const ports = await engine.portsOf(ref, call, work.signal);
      work.signal.throwIfAborted();
      let output = "";
      const update = (event: Omit<MotokoEventOf<"tool:update">, "type" | "toolCallId">) =>
        engine.publish(ref, {
          type: "live",
          head: at,
          event: { type: "tool:update", toolCallId: call.id, ...event },
        });
      const approver = approvedBy(next.decision);
      const result = await tool.execute(parsed.data, {
        ports,
        signal: work.signal,
        scope: ref.scope,
        sessionId: ref.sessionId,
        toolCallId: call.id,
        requestId: callRequestId(tool.kind, ref.scope, ref.sessionId, call.id),
        ...(approver !== undefined && { approvedBy: approver }),
        state,
        output(text) {
          output += text;
          pace ??= setTimeout(() => {
            pace = undefined;
            void update({ output });
          }, TIMING.outputMs);
        },
        update: async (details) => update({ details }),
      });
      outcome = returned(tool.name, result);
    } catch (error) {
      if (!work.signal.aborted) outcome = { status: "error", text: formatThrownValue(error), images: [] };
    }
  } finally {
    clearTimeout(pace);
    work.end();
    engine.checkOpen(ref.scope);
  }
  const updates = end();
  if (outcome === undefined) {
    if (time !== undefined && work.timedOut()) return timeUp(engine, ref, agent, at, calls, time.limit);
    return CONTINUE;
  }
  const kept = await withStoredImages(engine, ref, outcome);
  // A tool may return though it was stopped, and a call that was stopped changes no state.
  const endedWell = kept.status === "ok" && !work.signal.aborted;
  return finish(at, kept.status, kept.text, kept, work.spent(), endedWell ? updates : []);
}

/** Ends a run whose time is up, after cancelling what its open calls wait for. */
async function timeUp(
  engine: Engine,
  ref: SessionRef,
  agent: AgentDefinition,
  at: number,
  open: readonly OpenCall[],
  limit: number,
): Promise<AdvanceResult> {
  await cancel(engine, ref, agent, open);
  await engine.commitAt(ref, at, (fresh) =>
    ended(
      fresh,
      timeLimit(limit),
      open.map((call) => cutOffResult(call, CALL_ENDED.timedOut)),
    ),
  );
  return CONTINUE;
}

/**
 * One move of a deferred tool's call: it commits the call's reply token and deadline, then starts the tool with them,
 * then sleeps until the deadline, and ends the call with the reply that came or with an error once none did in time.
 */
async function deferred(
  engine: Engine,
  ref: SessionRef,
  run: number,
  open: OpenCall,
  tool: DeferredDefinition,
  args: unknown,
  head: number,
  finish: Finish,
): Promise<AdvanceResult> {
  const { call, defer, waiting, reply } = open;
  if (reply !== undefined) return finish(reply.isError ? "error" : "ok", reply.text);
  if (defer === undefined) {
    const entry: Entry = {
      type: "defer",
      toolCallId: call.id,
      token: newReplyToken(),
      until: Date.now() + tool.timeoutMs,
    };
    await engine.commitAt(ref, head, (fresh) => ({ doc: fresh, entries: [entry] }));
    return CONTINUE;
  }
  if (Date.now() >= defer.until) return finish("error", CALL_ENDED.noReply);
  if (waiting) return { kind: "sleep", ms: defer.until - Date.now() };
  const work = engine.work(ref, run);
  let failure: string | undefined;
  try {
    const context = await deferredContext(engine, ref, open, defer, work.signal);
    work.signal.throwIfAborted();
    await tool.start(args, context);
  } catch (error) {
    if (work.signal.aborted) return CONTINUE;
    failure = formatThrownValue(error);
  } finally {
    work.end();
    engine.checkOpen(ref.scope);
  }
  if (failure !== undefined) return finish("error", failure);
  await engine.commitAt(ref, head, (fresh) => ({
    doc: fresh,
    entries: [{ type: "wait", toolCallId: call.id, until: defer.until }],
  }));
  return CONTINUE;
}

/** What the step of a delegate's call reads of the tool round it is in. */
interface DelegateStep {
  readonly doc: SessionDoc;
  readonly run: number;
  readonly open: OpenCall;
  readonly tool: DelegateDefinition;
  readonly args: unknown;
  readonly time: TimeLeft | undefined;
  /** The next step of a run that stopped while the app's part of the call ran, or whose time ran out. */
  stopped(timedOut: boolean): Promise<AdvanceResult>;
  finish(outcome: Outcome, spent?: number): Promise<AdvanceResult>;
}

/**
 * One move of a delegate's call: it starts the call and makes a child session for each of its tasks, then submits the
 * tasks, then parks the run until every child's run ends, and ends the call with what `finish` makes of the answers.
 */
async function delegate(
  engine: Engine,
  ref: SessionRef,
  { doc, run, open, tool, args, time, stopped, finish }: DelegateStep,
): Promise<AdvanceResult> {
  const { call, delegate } = open;
  // The app's part of the call, `start` or `finish`, which the run's time limit counts.
  const ran = async <T>(
    job: (context: () => Promise<DelegateContext>) => Promise<T>,
    then: (value: T, spent: number) => Promise<AdvanceResult>,
  ): Promise<AdvanceResult> => {
    const work = engine.work(ref, run);
    work.limit(time);
    let settled: { readonly value: T } | { readonly failure: string };
    try {
      const value = await job(async () => {
        const ports = await engine.portsOf(ref, call, work.signal);
        work.signal.throwIfAborted();
        return {
          ports,
          signal: work.signal,
          scope: ref.scope,
          sessionId: ref.sessionId,
          toolCallId: call.id,
          requestId: callRequestId(tool.kind, ref.scope, ref.sessionId, call.id),
        };
      });
      settled = { value };
    } catch (error) {
      if (work.signal.aborted) return await stopped(work.timedOut());
      settled = { failure: formatThrownValue(error) };
    } finally {
      work.end();
      engine.checkOpen(ref.scope);
    }
    return "value" in settled
      ? then(settled.value, work.spent())
      : finish({ status: "error", text: settled.failure }, work.spent());
  };
  if (delegate === undefined) {
    return ran(
      async (context) => {
        const started = await startDelegate(tool, args, context);
        return "result" in started ? { ended: returned(tool.name, started.result) } : { started };
      },
      async (value, spent) => {
        if (value.ended !== undefined) return finish(await withStoredImages(engine, ref, value.ended), spent);
        const { started } = value;
        const at = Date.now();
        const made = started.tasks.map((task) => ({ ...task, id: crypto.randomUUID() }));
        // The commit of the entry makes the children it names, so a child session is always its call's: a step that
        // runs again, after a crash or on a second worker, or one whose run an abort ended first, leaves none behind.
        await engine.commitAt(ref, doc.head, (fresh) =>
          fresh.abort === undefined
            ? {
                doc: spend(fresh, spent),
                entries: [
                  {
                    type: "delegate",
                    toolCallId: call.id,
                    children: made.map(({ key, id, agent }) => ({ key, sessionId: id, agent })),
                    started,
                  },
                ],
                children: made.map(
                  ({
                    id,
                    agent,
                    model,
                    thinkingLevel = fresh.thinkingLevel,
                    maxTurns = fresh.maxTurns,
                    maxToolCalls = fresh.maxToolCalls,
                    maxRunCost = fresh.maxRunCost,
                  }) => ({
                    id,
                    doc: {
                      createdAt: at,
                      updatedAt: at,
                      agent,
                      parent: { sessionId: ref.sessionId },
                      model: model ?? tool.agents.find(({ kind }) => kind === agent)?.model ?? fresh.model,
                      ...(thinkingLevel !== undefined && { thinkingLevel }),
                      ...(maxTurns !== undefined && { maxTurns }),
                      ...(maxToolCalls !== undefined && { maxToolCalls }),
                      ...(maxRunCost !== undefined && { maxRunCost }),
                      providerSessionId: crypto.randomUUID(),
                      head: 0,
                      active: false,
                      queue: [],
                      submissions: {},
                    },
                  }),
                ),
              }
            : undefined,
        );
        return CONTINUE;
      },
    );
  }
  // Only an import leaves it out, and a call it brings has ended.
  const { tasks, state } = delegate.started!;
  const requestId = `delegate:${call.id}`;
  const read = await Promise.all(
    delegate.children.map(async (child) => {
      const at: SessionRef = { scope: ref.scope, sessionId: child.sessionId };
      const stored = await engine.store.read(at.scope, at.sessionId);
      return { child, at, stored, known: stored && ownSubmission(stored.doc.submissions, requestId) };
    }),
  );
  const unsent = read.filter(({ stored, known }) => stored !== undefined && known === undefined);
  if (unsent.length > 0) {
    await Promise.all(
      unsent.map(({ child, at }) =>
        engine.mutate(at, submitted({ text: tasks.find(({ key }) => key === child.key)!.task, requestId }, true)),
      ),
    );
    return CONTINUE;
  }
  // A child session takes its delegate's one task alone, so while its run goes on it has not answered. The answers are
  // read once none works, but for one whose agent the delegate lost, which nothing runs to its end.
  const working = read.some(
    ({ child, stored }) => stored?.doc.run !== undefined && tool.agents.some(({ kind }) => kind === child.agent),
  );
  const settled = await Promise.all(
    read.map(async ({ child, at, stored, known }) => {
      if (stored === undefined || known === undefined) {
        const text = `The child session ${child.sessionId} is gone`;
        return { child, answer: { text, isError: true, reason: "error" as const } };
      }
      const agent = tool.agents.find(({ kind }) => kind === child.agent);
      if (agent === undefined) {
        const text = `Delegate \`${tool.name}\` has no agent \`${child.agent}\``;
        return { child, answer: { text, isError: true, reason: "error" as const } };
      }
      const log = working ? [] : await engine.entries(at, stored.doc, 1);
      const answer = answerOf(agent, log, known.submissionId, "The sub-agent");
      if (answer === undefined && stored.doc.active) await engine.start(at);
      return { child, answer };
    }),
  );
  const answers = settled.flatMap(({ child, answer }) => (answer === undefined ? [] : [{ ...child, ...answer }]));
  if (answers.length < settled.length) return PARK;
  return ran(
    async (context) => returned(tool.name, await finishDelegate(tool, args, { answers, state }, context)),
    async (outcome, spent) => finish(await withStoredImages(engine, ref, outcome), spent),
  );
}

async function deferredContext(
  engine: Engine,
  ref: SessionRef,
  { call }: OpenCall,
  defer: DeferEntry,
  signal: AbortSignal,
): Promise<DeferredContext<unknown>> {
  const ports = await engine.portsOf(ref, call, signal);
  return {
    ports,
    signal,
    scope: ref.scope,
    sessionId: ref.sessionId,
    toolCallId: call.id,
    requestId: callRequestId("deferred", ref.scope, ref.sessionId, call.id),
    replyTo: { scope: ref.scope, sessionId: ref.sessionId, toolCallId: call.id, token: defer.token },
  };
}

/**
 * Cancels what the open calls of a run that stops wait for: it aborts a delegate's child sessions, and calls a deferred
 * tool's `cancel`, whose failure is reported as `cancel_failed`.
 */
export async function cancel(
  engine: Engine,
  ref: SessionRef,
  agent: AgentDefinition,
  open: readonly OpenCall[],
): Promise<void> {
  for (const { sessionId } of open.flatMap(({ delegate }) => delegate?.children ?? [])) {
    try {
      await engine.mutate({ scope: ref.scope, sessionId }, aborted);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
    }
  }
  const closing = engine.closing.signal;
  for (const each of open) {
    const { call, defer } = each;
    const tool = agent.tool(call.name);
    if (defer === undefined || tool?.kind !== "deferred" || tool.cancel === undefined) continue;
    const parsed = validated(tool.parameters, omitOfferedNulls(tool.jsonSchema.schema, call.arguments));
    if (!parsed.success) continue;
    try {
      await tool.cancel(parsed.data, await deferredContext(engine, ref, each, defer, closing));
    } catch (error) {
      // `portsOf` reported it already.
      if (error instanceof PortsUnavailableError) continue;
      if (closing.aborted) throw error;
      engine.report({ ...ref, kind: "cancel_failed", toolCallId: call.id, error });
    }
  }
}
