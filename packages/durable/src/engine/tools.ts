import type { ToolCall } from "@earendil-works/pi-ai";

import {
  declinedText,
  deferredRequestId,
  gateOf,
  isGated,
  newReplyToken,
  omitOfferedNulls,
  PortsUnavailableError,
  resultImages,
  SessionNotFoundError,
  storeImages,
  validated,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  ApprovedBy,
  DeferredContext,
  DeferredDefinition,
  DelegateDefinition,
  Image,
  JsonObject,
} from "@chia1104/motoko-core";
import type { MotokoEventOf, StoredImage } from "@chia1104/motoko-wire";

import type { AdvanceResult, SessionRef } from "../driver.ts";
import { answerOf } from "../log.ts";
import type { DecisionEntry, DeferEntry, Entry, OpenCall, ResultEntry, Step } from "../log.ts";
import type { SessionDoc } from "../store.ts";

import { aborted, submitted } from "./calls.ts";
import { CALL_ENDED, compacting, cutOffResult, ended, ownSubmission, resultEntry, spend, timeLimit } from "./doc.ts";
import { CONTINUE, PARK } from "./engine.ts";
import type { Engine } from "./engine.ts";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How a call ended: its text, then the images its tool made, which its result keeps in that order. */
type Outcome = Pick<ResultEntry, "status" | "details"> & {
  readonly text: string;
  readonly images?: readonly StoredImage[];
};

type Finish = (status: ResultEntry["status"], text: string, details?: ResultEntry["details"]) => Promise<AdvanceResult>;

/** Who approved a call, by its decision in the log: `undefined` for a call that waited for none. */
const approvedBy = (decision: DecisionEntry | undefined): ApprovedBy | undefined =>
  decision?.approved === true ? (decision.auto === true ? "auto" : "operator") : undefined;

/**
 * Whether the app's `autoApprove` lets a call the session's rule or the agent's policy gates run without an operator,
 * or `undefined` when the run stopped or the runtime closed while it was asked, which leaves the call for a later step.
 */
async function autoApproved(
  engine: Engine,
  ref: SessionRef,
  run: number,
  doc: SessionDoc,
  call: ToolCall,
  tier: string,
): Promise<boolean | undefined> {
  const work = engine.work(ref, run);
  try {
    const approved = await engine.autoApproved(
      {
        scope: ref.scope,
        sessionId: ref.sessionId,
        ...(doc.metadata !== undefined && { metadata: doc.metadata }),
        toolCallId: call.id,
        toolName: call.name,
        tier,
        // SAFETY: a call's arguments are the JSON object the model wrote.
        args: call.arguments as JsonObject,
      },
      ref,
      work.signal,
    );
    return work.signal.aborted ? undefined : approved;
  } catch (error) {
    if (work.signal.aborted) return undefined;
    throw error;
  } finally {
    work.end();
  }
}

/**
 * The step of a run whose model called tools: it takes one open call one move on. It parks the run at a call that
 * waits for a decision, ends a call that cannot run or was declined, runs an app tool's call to its result, or hands a
 * deferred tool's or a delegate's call on to `deferred` or `delegate`.
 */
export async function callTools(
  engine: Engine,
  ref: SessionRef,
  agent: AgentDefinition,
  doc: SessionDoc,
  { run, sequential, calls, inputs }: Extract<Step, { kind: "tools" }>,
): Promise<AdvanceResult> {
  const time = engine.timeLeft(ref, doc);
  if (time !== undefined && time.left <= 0) return timeUp(engine, ref, agent, doc.head, calls, time.limit);
  const offered = new Map(engine.offeredOf(agent, doc).map((tool) => [tool.name, tool]));
  const gated = ({ call, asked, defer, delegate }: OpenCall) =>
    asked ||
    (defer === undefined &&
      delegate === undefined &&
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
    details?: ResultEntry["details"],
    spent = 0,
    images?: Outcome["images"],
  ) => {
    await engine.commitAt(ref, at, (fresh) => ({
      doc: spend(fresh, spent),
      entries: [resultEntry(call.id, call.name, status, text, details, images)],
    }));
    return CONTINUE;
  };
  const tool = offered.get(call.name);
  if (tool === undefined) return finish(doc.head, "error", `Tool \`${call.name}\` is not available in this session`);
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
  const parsed = validated(tool.parameters, omitOfferedNulls(tool.jsonSchema.schema, call.arguments));
  if (!parsed.success) return finish(doc.head, "error", parsed.error);
  // The agent's `answer` runs no app code and takes no ports. A round of it alone ends the run.
  if (tool === agent.answer) return finish(doc.head, "ok", "Answered.");
  if (tool.kind === "deferred") {
    return deferred(engine, ref, run, next, tool, parsed.data, doc.head, (status, text) =>
      finish(doc.head, status, text),
    );
  }
  if (tool.kind === "delegate") {
    const { task } = tool.parameters.parse(parsed.data);
    return delegate(engine, ref, doc, next, tool, task, (status, text, details) =>
      finish(doc.head, status, text, details),
    );
  }
  let at = doc.head;
  const unsafe = tool.replay === "unsafe";
  if (unsafe && next.claimed) return finish(at, "aborted", CALL_ENDED.interrupted);
  // The work watches the session before an unsafe call is claimed, so a live channel that fails to subscribe throws
  // the step before the claim, and the call runs when the step is called again.
  const work = engine.work(ref, run);
  let outcome: Outcome | undefined;
  let produced: readonly Image[] = [];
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
      if (ports instanceof PortsUnavailableError) {
        outcome = { status: "error", text: ports.message };
      } else {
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
          ...(approver !== undefined && { approvedBy: approver }),
          output(text) {
            output += text;
            void update({ output });
          },
          update: async (details) => update({ details }),
        });
        produced = resultImages(tool.name, result.images);
        outcome = {
          status: "ok",
          text: result.text,
          images: produced,
          ...(result.details !== undefined && { details: result.details }),
        };
      }
    } catch (error) {
      if (!work.signal.aborted) outcome = { status: "error", text: messageOf(error) };
    }
  } finally {
    work.end();
    engine.checkOpen(ref.scope);
  }
  if (outcome === undefined) {
    if (time !== undefined && work.timedOut()) return timeUp(engine, ref, agent, at, calls, time.limit);
    return CONTINUE;
  }
  if (engine.images !== undefined && outcome.status === "ok" && produced.length > 0) {
    try {
      outcome = { ...outcome, images: await storeImages(engine.images, ref.scope, ref.sessionId, produced) };
    } catch (error) {
      // The tool ran already, so its call ends with an error the model reads instead of running again.
      outcome = { status: "error", text: messageOf(error) };
    }
  }
  return finish(at, outcome.status, outcome.text, outcome.details, work.spent(), outcome.images);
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
    if (context instanceof PortsUnavailableError) failure = context.message;
    else await tool.start(args, context);
  } catch (error) {
    if (work.signal.aborted) return CONTINUE;
    failure = messageOf(error);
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

/**
 * One move of a delegate's call: it makes the sub-agent's child session, then submits the task to it, then parks the
 * run until the child's run ends, and ends the call with the child's answer.
 */
async function delegate(
  engine: Engine,
  ref: SessionRef,
  doc: SessionDoc,
  { call, delegate }: OpenCall,
  tool: DelegateDefinition,
  task: string,
  finish: Finish,
): Promise<AdvanceResult> {
  const { agent } = tool;
  if (delegate === undefined) {
    const at = Date.now();
    const id = crypto.randomUUID();
    // The commit of the entry makes the child it names, so a child session is always its call's: a step that runs
    // again, after a crash or on a second worker, or one whose run an abort ended first, leaves none behind.
    await engine.commitAt(ref, doc.head, (fresh) => ({
      doc: fresh,
      entries: [{ type: "delegate", toolCallId: call.id, sessionId: id, agent: agent.kind }],
      child: {
        id,
        doc: {
          createdAt: at,
          updatedAt: at,
          agent: agent.kind,
          parent: { sessionId: ref.sessionId, toolCallId: call.id },
          model: agent.model ?? fresh.model,
          providerSessionId: crypto.randomUUID(),
          head: 0,
          active: false,
          queue: [],
          submissions: {},
        },
      },
    }));
    return CONTINUE;
  }
  const child: SessionRef = { scope: ref.scope, sessionId: delegate.sessionId };
  const details = { sessionId: delegate.sessionId, agent: delegate.agent };
  const stored = await engine.store.read(child.scope, child.sessionId);
  if (stored === undefined) return finish("error", `The child session ${delegate.sessionId} is gone`, details);
  const requestId = `delegate:${call.id}`;
  const { submissions, head } = stored.doc;
  const known = ownSubmission(submissions, requestId);
  if (known === undefined) {
    await engine.mutate(child, submitted({ text: task, requestId }, true));
    return CONTINUE;
  }
  const log = (await engine.log(child, 0)).filter(({ seq }) => seq <= head);
  const answer = answerOf(tool.agent, log, known.submissionId, "The sub-agent");
  if (answer === undefined) {
    if (stored.doc.active) await engine.start(child);
    return PARK;
  }
  return finish(answer.isError ? "error" : "ok", answer.text, details);
}

async function deferredContext(
  engine: Engine,
  ref: SessionRef,
  { call, round }: OpenCall,
  defer: DeferEntry,
  signal: AbortSignal,
): Promise<DeferredContext<unknown> | PortsUnavailableError> {
  const ports = await engine.portsOf(ref, call, signal);
  if (ports instanceof PortsUnavailableError) return ports;
  return {
    ports,
    signal,
    scope: ref.scope,
    sessionId: ref.sessionId,
    toolCallId: call.id,
    requestId: deferredRequestId(ref.scope, ref.sessionId, call.id, round),
    replyTo: { scope: ref.scope, sessionId: ref.sessionId, toolCallId: call.id, token: defer.token },
  };
}

/**
 * Cancels what the open calls of a run that stops wait for: it aborts a delegate's child session, and calls a deferred
 * tool's `cancel`, whose failure is reported as `cancel_failed`.
 */
export async function cancel(
  engine: Engine,
  ref: SessionRef,
  agent: AgentDefinition,
  open: readonly OpenCall[],
): Promise<void> {
  for (const { delegate } of open) {
    if (delegate === undefined) continue;
    try {
      await engine.mutate({ scope: ref.scope, sessionId: delegate.sessionId }, aborted);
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
    const context = await deferredContext(engine, ref, each, defer, closing);
    if (context instanceof PortsUnavailableError) continue;
    try {
      await tool.cancel(parsed.data, context);
    } catch (error) {
      if (closing.aborted) throw error;
      engine.report({ ...ref, kind: "cancel_failed", toolCallId: call.id, error });
    }
  }
}
