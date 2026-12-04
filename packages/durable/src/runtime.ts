import { isContextOverflow, isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai";
import type { AssistantMessage, ModelThinkingLevel, ThinkingLevel, Tool, ToolCall } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import * as z from "zod";

import {
  agentsOf,
  ApprovalNotPendingError,
  assertScope,
  InstanceClosedError,
  InvalidCursorError,
  InvalidRequestError,
  isGated,
  ModelsUnavailableError,
  omitOfferedNulls,
  PortsUnavailableError,
  refusedAsk,
  refusedTitle,
  ReplyNotPendingError,
  scopeKey,
  selectedTools,
  SessionBusyError,
  SessionNotFoundError,
  SessionOwnedError,
  storedRule,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  AgentInstance,
  AgentRuntime,
  AgentSession,
  ApprovalDecision,
  ApprovalOutcome,
  CompactOptions,
  ContinueInput,
  DeferredContext,
  DeliverReply,
  DeferredDefinition,
  DelegateDefinition,
  EventsOptions,
  ModelRef,
  ModelsResolver,
  ModelsSource,
  PortsResolver,
  PortsTarget,
  ReplyInput,
  ReplyResult,
  SessionChange,
  SessionInfo,
  SessionOptions,
  SessionSettings,
  StorageScope,
  SubmitInput,
  SubmitResult,
  ToolDefinition,
  WithdrawResult,
} from "@chia1104/motoko-core";
import { decodeCursor, encodeCursor, titleOf } from "@chia1104/motoko-wire";
import type { AgentWireEvent, AgentWireEventOf, ReplyAddress, StreamItem, Usage } from "@chia1104/motoko-wire";

import {
  contextTokens,
  planCompaction,
  RESERVE_TOKENS,
  SUMMARY_SYSTEM_PROMPT,
  summaryOf,
  summaryPrompt,
} from "./compaction.ts";
import { memoryDriver } from "./driver.ts";
import type { AdvanceResult, MemoryDriver, SessionRef } from "./driver.ts";
import { answerOf, callsOf, clip, endOf, eventsOf, messagesOf, nextStep, startsRun, usageOf } from "./log.ts";
import type { DeferEntry, EndEntry, Entry, LoggedEntry, OpenCall, ResultEntry, Step } from "./log.ts";
import { memoryLiveChannel, topicOf } from "./store.ts";
import type {
  CompactionState,
  LiveChannel,
  LiveNotice,
  PendingReply,
  QueuedInput,
  SessionDoc,
  SessionStore,
  StoredSession,
} from "./store.ts";

/**
 * A failure that fails no call of the app's. `advance_failed` is a throw of `advance` that the in-process loop will
 * call again. `ports_failed` and `models_failed` name a tool call or a model request that failed for it.
 * `reply_failed` names an ask whose answer `deliverReply` failed to deliver: the delivery from 1, where it went without
 * its token, and whether it was the last.
 */
export type DurableReport =
  | {
      readonly scope: StorageScope;
      readonly sessionId: string;
      readonly kind: "advance_failed" | "live_failed" | "models_failed" | "ports_failed" | "cancel_failed";
      readonly error: unknown;
      readonly toolCallId?: string;
    }
  | {
      readonly scope: StorageScope;
      readonly sessionId: string;
      readonly kind: "reply_failed";
      readonly requestId: string;
      readonly to: Omit<ReplyAddress, "token">;
      readonly attempt: number;
      readonly gaveUp: boolean;
      readonly error: unknown;
    };

/**
 * One request the runtime sent a model for a session: for a reply of its run, or for a compaction's summary. It is
 * reported once the request returns, whatever becomes of it, so a request that failed, was stopped, or whose step
 * another worker committed first is reported too, since its provider may have billed it.
 */
export interface DurableUsage {
  readonly scope: StorageScope;
  readonly sessionId: string;
  readonly purpose: "reply" | "compaction";
  /** The provider and model that answered. */
  readonly model: ModelRef;
  readonly usage: Usage;
}

interface DurableRuntimeCommonOptions<Ports> {
  readonly agents: readonly AgentDefinition<Ports>[];
  readonly store: SessionStore;
  /** Carries live events and changes between the processes that serve a session. It defaults to this process's. */
  readonly live?: LiveChannel;
  /**
   * Starts the app's driver for a session that got work: something that calls `advance(ref)` until it returns `park`
   * or `done`, calls it again when it throws, and waits as `sleep` says. A start while one runs is harmless. When it is
   * left out, the runtime runs that loop itself, in this process, with `memoryDriver`.
   */
  readonly start?: (ref: SessionRef) => void | Promise<void>;
  /** The model of a new session that names none and whose agent names none. */
  readonly defaultModel?: ModelRef;
  /** How hard the model thinks in a session that does not say. Default: `"off"`. */
  readonly thinkingLevel?: ModelThinkingLevel;
  /**
   * How often a model request that failed for a passing reason, such as an overloaded provider, is sent again, and
   * the wait before the first resend, which doubles each time. Default: 3 times, from 2000 ms.
   */
  readonly retry?: { readonly maxRetries?: number; readonly baseDelayMs?: number };
  /**
   * Delivers an ask's answer to the address its asker gave. Resolve once the reply landed or was refused for good, as
   * `reply_not_pending` and `session_not_found` are, and reject to have it tried again later. Without it, `submit`
   * refuses `replyTo`.
   */
  readonly deliverReply?: DeliverReply;
  readonly onReport?: (report: DurableReport) => void;
  /** Gets the usage of each model request, to meter it. A throw is ignored. */
  readonly onUsage?: (usage: DurableUsage) => void;
  /**
   * How many milliseconds a run may spend in model requests and tool calls, summed, before it ends with `time_limit`,
   * by the session's scope and the kind of the agent it runs. Waits for an operator, a reply or a child session do not
   * count. Undefined: no limit.
   */
  readonly maxRunMs?: (session: { readonly scope: StorageScope; readonly agent: string }) => number | undefined;
}

/** Model access, either one `models` for every instance or `modelsFor`, resolved for each model request. */
export type DurableModelsOption =
  | { readonly models: ModelsSource; readonly modelsFor?: never }
  | { readonly modelsFor: ModelsResolver; readonly models?: never };

/** Ports, either one object for every tool call or `portsFor`, resolved for each call right before it runs. */
export type DurablePortsOption<Ports> =
  | { readonly ports: Ports; readonly portsFor?: never }
  | { readonly portsFor: PortsResolver<Ports>; readonly ports?: never };

export type DurableRuntimeOptions<Ports> = DurableRuntimeCommonOptions<Ports> &
  DurableModelsOption &
  DurablePortsOption<Ports>;

/** The session API on a `SessionStore`, and the step a driver takes. */
export interface DurableRuntime extends AgentRuntime {
  /**
   * Takes the session's next step and commits it: it takes an input, asks the model once, ends one tool call, makes or
   * submits to a delegate's child session, delivers an ask's answer, parks the run at a gated call or a delegate's call,
   * or ends the run. Calling it again, at once or after a throw, is safe: it reads what is
   * committed and does what comes next, and a step another call committed first is not committed twice.
   */
  advance(ref: SessionRef): Promise<AdvanceResult>;
}

/** When a failed delivery of an ask's answer goes again: after 1 s, doubling to at most 5 minutes, for a day. */
const DELIVERY = { firstMs: 1_000, maxMs: 5 * 60_000, giveUpMs: 24 * 60 * 60_000 };

const CONTINUE: AdvanceResult = { kind: "continue" };
const PARK: AdvanceResult = { kind: "park" };
const DONE: AdvanceResult = { kind: "done" };

const INTERRUPTED =
  "The call was cut off before it returned, so it may or may not have taken effect. Check before calling it again.";
const STOPPED = "The run was stopped before this call ended.";
const TIMED_OUT = "The run reached its time limit before this call ended.";
/** setTimeout's longest delay. A time limit with more left than this is checked at the run's next step instead. */
const MAX_DELAY = 2 ** 31 - 1;
const DECLINED = "The operator declined this call.";
const NO_REPLY = "No reply came in time.";
/** The answer to an ask whose input an abort dropped, as motoko-pi's courier gives it. */
const NEVER_ANSWERED = { text: "The asked agent never answered.", isError: true };

const now = () => Date.now();

/** A deferred call's reply token: 24 random bytes in hex, as motoko-pi makes it. */
const newToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Compares a reply token in a time that does not depend on where it differs, so a guess learns nothing. */
function sameToken(expected: string, given: string): boolean {
  let diff = expected.length ^ given.length;
  for (let index = 0; index < expected.length; index += 1) {
    diff |= expected.charCodeAt(index) ^ (given.charCodeAt(index) || 0);
  }
  return diff === 0;
}

type RunningCompaction = Extract<CompactionState, { status: "running" }>;

const compacting = (doc: SessionDoc) => doc.compaction?.status === "running";

/** The document with its compaction state replaced, or removed when `state` is undefined. */
function withCompaction(doc: SessionDoc, state: CompactionState | undefined): SessionDoc {
  const { compaction: _compaction, ...rest } = doc;
  return state === undefined ? rest : { ...rest, compaction: state };
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const turns = (count: number) => `${count} turn${count === 1 ? "" : "s"}`;

function checkMaxTurns(value: unknown): asserts value is number {
  if (!(Number.isInteger(value) && (value as number) >= 1)) {
    throw new RangeError(`\`maxTurns\` must be an integer of 1 or more, got ${String(value)}`);
  }
}

/** A change to one session, built from the session as it was read. */
interface Change {
  readonly doc: SessionDoc;
  readonly entries?: readonly Entry[];
}

/**
 * What a session call builds from the session it read: what it returns, and the change to commit, if any. `restart`
 * starts the driver also for a session that is active already: for a retry of a call whose commit landed but whose
 * driver start may not have run, and for a change that a sleeping step must see before its sleep ends.
 */
interface Built<T> {
  readonly result: T;
  readonly change?: Change;
  readonly restart?: boolean;
}

interface Read {
  readonly stored: StoredSession;
  /** The session's whole log, read once per attempt. */
  log(): Promise<LoggedEntry[]>;
}

const infoOf = ({ id, doc }: StoredSession): SessionInfo => {
  const title = doc.title ?? doc.firstMessage;
  return {
    id,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...(title !== undefined && { title }),
    ...(doc.metadata !== undefined && { metadata: doc.metadata }),
  };
};

/** Applies a change's entries to the session's document: its head, its open run, and the state a run holds. */
function applied(before: SessionDoc, change: Change): { doc: SessionDoc; entries: LoggedEntry[] } {
  const entries = (change.entries ?? []).map((entry, index) => ({ seq: before.head + index + 1, entry }));
  const { run: _run, abort: changedAbort, retry: changedRetry, worked: changedWorked, ...doc } = change.doc;
  let run = before.run;
  let abort = changedAbort;
  let retry = changedRetry;
  let worked = changedWorked;
  for (const { seq, entry } of entries) {
    if (startsRun(entry)) run = seq;
    if (entry.type === "assistant" || entry.type === "end") retry = undefined;
    if (entry.type === "end") run = abort = worked = undefined;
  }
  return {
    doc: {
      ...doc,
      head: before.head + entries.length,
      ...(run !== undefined && { run }),
      ...(abort !== undefined && { abort }),
      ...(retry !== undefined && { retry }),
      ...(worked !== undefined && { worked }),
    },
    entries,
  };
}

/** The document with `ms` more of work in its run. */
const spend = (doc: SessionDoc, ms: number): SessionDoc =>
  ms === 0 ? doc : { ...doc, worked: (doc.worked ?? 0) + ms };

const timeLimit = (limit: number): Ending => ({ reason: "error", code: "time_limit", error: `${limit} ms` });

/** Aborts `controller` once `ms` pass, unless `clear` comes first, and says whether it did. */
function timeout(ms: number | undefined, controller: AbortController) {
  let fired = false;
  const timer =
    ms === undefined || ms > MAX_DELAY
      ? undefined
      : setTimeout(() => {
          fired = true;
          controller.abort();
        }, ms);
  return { fired: () => fired, clear: () => clearTimeout(timer) };
}

class DurableEngine<Ports> implements DurableRuntime {
  readonly #options: DurableRuntimeOptions<Ports>;
  /** The agents that have instances, by kind. */
  readonly #roots: ReadonlyMap<string, AgentDefinition>;
  /** Those and the sub-agents their delegates reach, by kind. */
  readonly #agents: ReadonlyMap<string, AgentDefinition>;
  readonly #store: SessionStore;
  readonly #live: LiveChannel;
  readonly #closing = new AbortController();
  readonly #driver: MemoryDriver | undefined;

  constructor(options: DurableRuntimeOptions<Ports>) {
    this.#options = options;
    this.#agents = agentsOf(options.agents);
    this.#roots = new Map(options.agents.map((agent) => [agent.kind, agent]));
    this.#store = options.store;
    this.#live = options.live ?? memoryLiveChannel();
    this.#driver =
      options.start === undefined
        ? memoryDriver(
            (ref) => this.advance(ref),
            (ref, error) => this.#report({ ...ref, kind: "advance_failed", error }),
          )
        : undefined;
  }

  get(agent: AgentDefinition | string, name: string): AgentInstance {
    const kind = typeof agent === "string" ? agent : agent.kind;
    const known = this.#roots.get(kind);
    if (known === undefined || (typeof agent !== "string" && agent !== known)) {
      throw new TypeError(`The runtime serves no agent of kind \`${kind}\``);
    }
    const scope = { kind, name };
    assertScope(scope);
    return {
      scope,
      agent: known,
      createSession: (options) => this.#createSession(scope, known, options),
      listSessions: async () => {
        this.#checkOpen(scope);
        // A child session belongs to its delegate's call, not to the list.
        return (await this.#store.list(scope)).filter(({ doc }) => doc.parent === undefined).map(infoOf);
      },
      session: (id) => this.#session({ scope, sessionId: id }, known),
    };
  }

  async close(): Promise<void> {
    this.#closing.abort();
    await this.#driver?.close();
  }

  async advance(ref: SessionRef): Promise<AdvanceResult> {
    const { next, delivery } = await this.#step(ref);
    // A step that commits nothing may follow one whose commit landed but whose notice was lost with its process, so a
    // reader waiting on the session is told to read it again.
    if (next.kind === "park" || next.kind === "done") this.#publish(ref, { type: "changed" });
    // A delivery that backs off wakes the driver once it is due, whatever the step waits for, such as an approval.
    if (delivery === undefined || next.kind === "continue") return next;
    const ms = Math.max(delivery - now(), 0);
    return next.kind === "sleep" && next.ms <= ms ? next : { kind: "sleep", ms };
  }

  /** The session's next step, and when a delivery that backs off is due, if one is. */
  async #step(ref: SessionRef): Promise<{ readonly next: AdvanceResult; readonly delivery?: number | undefined }> {
    this.#checkOpen(ref.scope);
    const stored = await this.#store.read(ref.scope, ref.sessionId);
    if (stored === undefined) return { next: DONE };
    const { doc } = stored;
    const agent = this.#agentOf(ref.scope, doc);
    const log = (await this.#store.entries(ref.scope, ref.sessionId, 0)).filter(({ seq }) => seq <= doc.head);
    const step = nextStep(log);
    if (doc.abort !== undefined) {
      const open = step.kind === "tools" ? step.calls : [];
      // The work of a deferred call and a delegate's child session stop before the call ends. A step that runs again
      // stops them again.
      if (doc.abort === doc.run) await this.#cancel(ref, agent, open);
      await this.#commitAt(ref, doc.head, (fresh) => {
        if (fresh.abort !== fresh.run) {
          // The run it stopped has ended already.
          const { abort: _abort, ...rest } = fresh;
          return { doc: rest };
        }
        const stopped = open.map(({ call }) => this.#result(call.id, call.name, "aborted", STOPPED));
        // A compaction that holds the run up goes with it, as a child of the run's request.
        const held = fresh.compaction?.status === "running" && fresh.compaction.holds?.run === fresh.run;
        return ended(held ? withCompaction(fresh, undefined) : fresh, { reason: "aborted", code: "aborted" }, stopped);
      });
      return { next: CONTINUE };
    }
    const reply = nextReply(doc, log);
    if (reply !== undefined && "answer" in reply)
      return { next: await this.#deliver(ref, reply.pending, reply.answer) };
    const delivery = reply?.at;
    // A compaction lands between two steps, which are a run's boundaries here, so its summary keeps every open call.
    if (doc.compaction?.status === "running")
      return { next: await this.#compact(ref, doc, log, doc.compaction), delivery };
    switch (step.kind) {
      case "idle":
        // The driver stays responsible for a session whose delivery backs off, so it does not go inactive.
        return { next: delivery === undefined ? await this.#idle(ref, doc) : DONE, delivery };
      case "model":
        return { next: await this.#ask(ref, agent, doc, log, step), delivery };
      case "tools":
        return { next: await this.#tools(ref, agent, doc, step.run, step.calls), delivery };
    }
  }

  /**
   * Delivers an ask's answer with the app's `deliverReply`. A delivery that fails is reported and goes again after a
   * backoff, until a day after the first one, and a session deleted meanwhile sends nothing. The session's next step
   * waits for it.
   */
  async #deliver(
    ref: SessionRef,
    pending: PendingReply,
    answer: { readonly text: string; readonly isError: boolean },
  ): Promise<AdvanceResult> {
    const tried = now();
    const controller = new AbortController();
    const unwatch = this.#watch(ref, undefined, controller);
    let failure: { readonly error: unknown } | undefined;
    try {
      const deliver = this.#options.deliverReply;
      if (deliver === undefined) throw new Error("This runtime has no `deliverReply`");
      await deliver({ to: pending.to, ...answer }, controller.signal);
    } catch (error) {
      // A deleted session sends nothing, and one whose runtime closed delivers when it steps again.
      if (controller.signal.aborted) return CONTINUE;
      failure = { error };
    } finally {
      unwatch();
      this.#checkOpen(ref.scope);
    }
    const attempts = (pending.failed?.attempts ?? 0) + 1;
    const since = pending.failed?.since ?? tried;
    const gaveUp = failure !== undefined && now() - since >= DELIVERY.giveUpMs;
    if (failure !== undefined) {
      const { token: _token, ...to } = pending.to;
      const { requestId } = pending;
      this.#report({ ...ref, kind: "reply_failed", requestId, to, attempt: attempts, gaveUp, ...failure });
    }
    await this.#commitWith(ref, (fresh) => {
      const replies = fresh.replies ?? [];
      const index = replies.findIndex(({ requestId }) => requestId === pending.requestId);
      if (index === -1) return undefined;
      if (failure === undefined || gaveUp) return { doc: withReplies(fresh, replies.toSpliced(index, 1)) };
      const at = now() + Math.min(DELIVERY.firstMs * 2 ** (attempts - 1), DELIVERY.maxMs);
      return { doc: withReplies(fresh, replies.with(index, { ...replies[index]!, failed: { attempts, at, since } })) };
    });
    return CONTINUE;
  }

  /**
   * No run is going, so the driver has nothing to do. A call that gives the session work starts a run in its own
   * commit, which moves the head, so the session goes inactive only when none did meanwhile.
   */
  async #idle(ref: SessionRef, doc: SessionDoc): Promise<AdvanceResult> {
    if (!doc.active) return DONE;
    // A child's run ended, so its delegate's call has its answer, which the parent's next step takes. A crash before
    // this session goes inactive starts the parent again.
    if (doc.parent !== undefined) await this.#start({ scope: ref.scope, sessionId: doc.parent.sessionId });
    const parked = await this.#commitAt(ref, doc.head, (fresh) =>
      compacting(fresh) ? undefined : { doc: { ...fresh, active: false } },
    );
    return parked ? DONE : CONTINUE;
  }

  async #ask(
    ref: SessionRef,
    agent: AgentDefinition,
    doc: SessionDoc,
    log: readonly LoggedEntry[],
    step: Extract<Step, { kind: "model" }>,
  ): Promise<AdvanceResult> {
    const end = async (ending: Ending) => {
      await this.#commitAt(ref, doc.head, (fresh) => ended(fresh, ending));
      return CONTINUE;
    };
    if (step.afterTools && doc.maxTurns !== undefined && step.rounds >= doc.maxTurns) {
      return end({ reason: "error", code: "turn_limit", error: turns(doc.maxTurns) });
    }
    // A run out of time ends before it takes a steer, which then waits for the next run, as a failed run leaves inputs.
    const time = this.#timeLeft(ref, doc);
    if (time !== undefined && time.left <= 0) return end(timeLimit(time.limit));
    if (step.afterTools && !step.steered && doc.queue.some((input) => input.whenBusy === "steer")) {
      await this.#commitAt(ref, doc.head, (fresh) => {
        const { entries, queue } = takeInputs(fresh.queue, "round");
        return entries.length === 0 ? undefined : { doc: { ...fresh, queue }, entries };
      });
      return CONTINUE;
    }
    const messages = messagesOf(log);
    if (step.continued && !step.afterTools && (messages.at(-1)?.role ?? "assistant") === "assistant") {
      return end({ reason: "error", code: "nothing_to_answer" });
    }
    if (doc.retry !== undefined && doc.retry.at > now()) return { kind: "sleep", ms: doc.retry.at - now() };
    let models: Models;
    try {
      models = await this.#models(ref.scope);
    } catch (error) {
      this.#report({ ...ref, kind: "models_failed", error });
      return end({
        reason: "error",
        code: "model_error",
        error: clip(new ModelsUnavailableError(ref.scope, error).message),
      });
    }
    const model = models.getModel(doc.model.provider, doc.model.modelId);
    if (model === undefined) {
      return end({ reason: "error", code: "no_model", error: `No model ${doc.model.provider}/${doc.model.modelId}` });
    }
    // A request whose context nears the model's window waits for a compaction first. A compaction always summarizes
    // entries the last one kept, so a log that has not grown since finds nothing to cut and the request goes.
    if (
      model.contextWindow > 0 &&
      contextTokens(log) > model.contextWindow - RESERVE_TOKENS &&
      planCompaction(log) !== undefined
    ) {
      return this.#startCompaction(ref, doc.head, { reason: "threshold", holds: { run: step.run } });
    }
    const level = doc.thinkingLevel ?? this.#options.thinkingLevel ?? "off";
    const tools: Tool[] = this.#toolsOf(agent, doc).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.jsonSchema.offered,
    }));
    const controller = new AbortController();
    const unwatch = this.#watch(ref, step.run, controller);
    const timer = timeout(time?.left, controller);
    const started = now();
    let message: AssistantMessage;
    try {
      const stream = models.streamSimple(
        model,
        { systemPrompt: agent.instructions, messages, tools },
        { signal: controller.signal, ...(level !== "off" && { reasoning: level as ThinkingLevel }) },
      );
      const messageId = `stream-${doc.head + 1}`;
      const live = (event: AgentWireEvent) => this.#publish(ref, { type: "live", head: doc.head, event });
      for await (const event of stream) {
        if (event.type === "start") live({ type: "assistant:start", messageId });
        else if (event.type === "text_delta" || event.type === "thinking_delta") {
          const channel = event.type === "text_delta" ? "text" : "thinking";
          live({ type: "assistant:delta", messageId, channel, delta: event.delta });
        }
      }
      message = await stream.result();
    } finally {
      unwatch();
      timer.clear();
    }
    const spent = time === undefined ? 0 : now() - started;
    this.#meter(ref, "reply", message);
    this.#checkOpen(ref.scope);
    if (time !== undefined && timer.fired()) {
      // A reply that came back whole, from a provider that ignored the stop, has calls that end unrun, or the model
      // would later read calls without results.
      const stopped = callsOf(message).map((call) => this.#result(call.id, call.name, "aborted", TIMED_OUT));
      await this.#commitAt(ref, doc.head, (fresh) =>
        ended(fresh, timeLimit(time.limit), [{ type: "assistant", message }, ...stopped]),
      );
      return CONTINUE;
    }
    // Only a compaction makes a request the window overflowed fit, so it is never sent again as it was.
    const overflow = message.stopReason === "error" && isContextOverflow(message);
    if (overflow && planCompaction(log) !== undefined) {
      return this.#startCompaction(
        ref,
        doc.head,
        { reason: "overflow", holds: { run: step.run, overflow: clip(message.errorMessage ?? "Context overflow") } },
        [{ type: "assistant", message }],
        spent,
      );
    }
    const attempt = (doc.retry?.attempt ?? 0) + 1;
    const retry = this.#options.retry;
    if (
      message.stopReason === "error" &&
      !overflow &&
      attempt <= (retry?.maxRetries ?? 3) &&
      isRetryableAssistantError(message)
    ) {
      const ms = retryDelayMs({ baseDelayMs: retry?.baseDelayMs ?? 2000 }, attempt);
      const error = clip(message.errorMessage ?? "The model request failed");
      await this.#commitAt(ref, doc.head, (fresh) => ({
        doc: { ...spend(fresh, spent), retry: { attempt, at: now() + ms, error } },
      }));
      return { kind: "sleep", ms };
    }
    const ending = endOf(message);
    await this.#commitAt(ref, doc.head, (fresh) =>
      ending === undefined
        ? { doc: spend(fresh, spent), entries: [{ type: "assistant", message }] }
        : ended(fresh, ending, [{ type: "assistant", message }]),
    );
    return CONTINUE;
  }

  /**
   * Asks the model for the summary of what the session's context may drop, and commits it as a `compaction` entry. A
   * context too small to cut ends the compaction without a summary. The summary lands as long as the compaction is
   * still the one asked for, even after other commits, because the entries they add come after the cut and are kept.
   */
  async #compact(
    ref: SessionRef,
    doc: SessionDoc,
    log: readonly LoggedEntry[],
    compaction: RunningCompaction,
  ): Promise<AdvanceResult> {
    const { holds } = compaction;
    const settle = async (state: CompactionState | undefined, entries: Entry[] = [], held?: string) => {
      await this.#commitWith(ref, (fresh) => {
        if (fresh.compaction?.status !== "running" || fresh.compaction.id !== compaction.id) return undefined;
        const doc = withCompaction(fresh, state);
        // The run it held up ends, unless it ended meanwhile.
        return held !== undefined && fresh.run === holds?.run
          ? ended(doc, { reason: "error", code: "model_error", error: clip(held) })
          : { doc, entries };
      });
      return CONTINUE;
    };
    const fail = (error: string) =>
      settle({ status: "failed", error: clip(error) }, [], holds && (holds.overflow ?? `Compaction failed: ${error}`));
    const plan = planCompaction(log);
    // Nothing to cut: a threshold's request may still fit, an overflowed one does not.
    if (plan === undefined) return settle(undefined, [], holds?.overflow);
    if (compaction.retry !== undefined && compaction.retry.at > now()) {
      return { kind: "sleep", ms: compaction.retry.at - now() };
    }
    let models: Models;
    try {
      models = await this.#models(ref.scope);
    } catch (error) {
      this.#report({ ...ref, kind: "models_failed", error });
      return fail(new ModelsUnavailableError(ref.scope, error).message);
    }
    const model = models.getModel(doc.model.provider, doc.model.modelId);
    if (model === undefined) return fail(`Model ${doc.model.provider}/${doc.model.modelId} is not available`);
    const level = doc.thinkingLevel ?? this.#options.thinkingLevel ?? "off";
    // An abort of the run going on, the session's deletion or the runtime's close stops the request, as it stops a
    // model request, so none of them waits for the provider.
    const controller = new AbortController();
    const unwatch = this.#watch(ref, doc.run, controller);
    let message: AssistantMessage;
    try {
      message = await models.completeSimple(
        model,
        { systemPrompt: SUMMARY_SYSTEM_PROMPT, messages: [summaryPrompt(plan.messages, compaction.instructions)] },
        {
          signal: controller.signal,
          maxTokens: Math.min(Math.floor(0.8 * RESERVE_TOKENS), model.maxTokens > 0 ? model.maxTokens : Infinity),
          cacheRetention: "none",
          ...(level !== "off" && { reasoning: level as ThinkingLevel }),
        },
      );
    } finally {
      unwatch();
    }
    this.#meter(ref, "compaction", message);
    this.#checkOpen(ref.scope);
    // The abort's step, or the deletion, decides what becomes of the compaction.
    if (controller.signal.aborted) return CONTINUE;
    const outcome = summaryOf(message);
    if ("summary" in outcome) {
      const { summary } = outcome;
      return settle(undefined, [
        { type: "compaction", summary, firstKept: plan.firstKept, reason: compaction.reason, at: now() },
      ]);
    }
    const attempt = (compaction.retry?.attempt ?? 0) + 1;
    const retry = this.#options.retry;
    if (!outcome.retryable || attempt > (retry?.maxRetries ?? 3)) return fail(outcome.error);
    const ms = retryDelayMs({ baseDelayMs: retry?.baseDelayMs ?? 2000 }, attempt);
    await settle({ ...compaction, retry: { attempt, at: now() + ms } });
    return { kind: "sleep", ms };
  }

  /** Starts a compaction of the runtime's own, with `entries`, as long as the session is still at `head`. */
  async #startCompaction(
    ref: SessionRef,
    head: number,
    { reason, holds }: { reason: "threshold" | "overflow"; holds: NonNullable<RunningCompaction["holds"]> },
    entries: Entry[] = [],
    spent = 0,
  ): Promise<AdvanceResult> {
    await this.#commitAt(ref, head, (fresh) => ({
      doc: withCompaction(spend(fresh, spent), { status: "running", id: crypto.randomUUID(), reason, holds }),
      entries,
    }));
    return CONTINUE;
  }

  async #tools(
    ref: SessionRef,
    agent: AgentDefinition,
    doc: SessionDoc,
    run: number,
    calls: readonly OpenCall[],
  ): Promise<AdvanceResult> {
    // A run out of time ends before its next call: it asks for no decision, starts no deferred call and makes no child.
    const time = this.#timeLeft(ref, doc);
    if (time !== undefined && time.left <= 0) return this.#timeUp(ref, agent, doc.head, calls, time.limit);
    const offered = new Map(this.#toolsOf(agent, doc).map((tool) => [tool.name, tool]));
    // A call asked about keeps waiting for its decision, even after the session's rule changed, and a deferred or
    // delegate's call that went past the gate is never gated again.
    const gated = ({ call, asked, defer, delegate }: OpenCall) =>
      asked ||
      (defer === undefined &&
        delegate === undefined &&
        offered.has(call.name) &&
        isGated(agent, offered.get(call.name)!, doc.requiresApproval));
    // The calls no one has to decide run first, then the gated ones, one decision at a time, in the model's order.
    const next = calls.find((call) => !gated(call)) ?? calls[0]!;
    const { call } = next;
    const finish = async (
      at: number,
      status: ResultEntry["status"],
      text: string,
      details?: ResultEntry["details"],
      spent = 0,
    ) => {
      await this.#commitAt(ref, at, (fresh) => ({
        doc: spend(fresh, spent),
        entries: [this.#result(call.id, call.name, status, text, details)],
      }));
      return CONTINUE;
    };
    const tool = offered.get(call.name);
    if (tool === undefined) return finish(doc.head, "error", `Tool \`${call.name}\` is not available in this session`);
    if (gated(next)) {
      if (next.decision === undefined) {
        if (!next.asked) {
          const parked = await this.#commitAt(ref, doc.head, (fresh) =>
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
        const parked = await this.#commitAt(ref, doc.head, (fresh) =>
          fresh.abort === undefined && !compacting(fresh) ? { doc: { ...fresh, active: false } } : undefined,
        );
        return parked ? PARK : CONTINUE;
      }
      if (!next.decision.approved) return finish(doc.head, "error", next.decision.comment ?? DECLINED);
    }
    const parsed = tool.parameters.safeParse(omitOfferedNulls(tool.jsonSchema.schema, call.arguments));
    if (!parsed.success) return finish(doc.head, "error", z.prettifyError(parsed.error));
    if (tool.kind === "deferred") {
      return this.#deferred(ref, run, next, tool, parsed.data, doc.head, (status, text) =>
        finish(doc.head, status, text),
      );
    }
    if (tool.kind === "delegate") {
      const { task } = tool.parameters.parse(parsed.data);
      return this.#delegate(ref, doc, next, tool, task, (status, text, details) =>
        finish(doc.head, status, text, details),
      );
    }
    let at = doc.head;
    if (tool.replay === "unsafe") {
      if (next.claimed) return finish(at, "aborted", INTERRUPTED);
      const claimed = await this.#commitAt(ref, at, (fresh) => ({
        doc: fresh,
        entries: [{ type: "claim", toolCallId: call.id }],
      }));
      if (!claimed) return CONTINUE;
      at += 1;
    }
    const controller = new AbortController();
    const unwatch = this.#watch(ref, run, controller);
    const timer = timeout(time?.left, controller);
    const started = now();
    // How the call ended, or undefined for a call its stop cut off.
    let outcome: { status: ResultEntry["status"]; text: string; details?: ResultEntry["details"] } | undefined;
    try {
      const ports = await this.#portsOf(ref, call, controller.signal);
      // `portsFor` may resolve after the stop it ignored, and then the call does not start.
      controller.signal.throwIfAborted();
      if (ports instanceof PortsUnavailableError) {
        outcome = { status: "error", text: ports.message };
      } else {
        let output = "";
        const update = (event: Omit<AgentWireEventOf<"tool:update">, "type" | "toolCallId">) =>
          this.#publish(ref, { type: "live", head: at, event: { type: "tool:update", toolCallId: call.id, ...event } });
        const result = await tool.execute(parsed.data, {
          ports,
          signal: controller.signal,
          scope: ref.scope,
          sessionId: ref.sessionId,
          toolCallId: call.id,
          output(text) {
            output += text;
            void update({ output });
          },
          update: async (details) => update({ details }),
        });
        outcome = { status: "ok", text: result.text, details: result.details };
      }
    } catch (error) {
      if (!controller.signal.aborted) outcome = { status: "error", text: messageOf(error) };
    } finally {
      unwatch();
      timer.clear();
      // A runtime that closed commits nothing more: the next worker to step the session takes the call up again.
      this.#checkOpen(ref.scope);
    }
    if (outcome === undefined) {
      if (time !== undefined && timer.fired()) return this.#timeUp(ref, agent, at, calls, time.limit);
      // A call the abort stopped is ended by the abort's step.
      return CONTINUE;
    }
    return finish(at, outcome.status, outcome.text, outcome.details, time === undefined ? 0 : now() - started);
  }

  /** What is left of the run's time limit, or undefined when its agent has none. */
  #timeLeft(ref: SessionRef, doc: SessionDoc): { readonly limit: number; readonly left: number } | undefined {
    const limit = this.#options.maxRunMs?.({ scope: ref.scope, agent: doc.agent ?? ref.scope.kind });
    return limit === undefined ? undefined : { limit, left: limit - (doc.worked ?? 0) };
  }

  /**
   * Ends the run at its time limit, with the calls of its round that have not ended, whose work stops first, as an
   * abort stops it.
   */
  async #timeUp(
    ref: SessionRef,
    agent: AgentDefinition,
    at: number,
    open: readonly OpenCall[],
    limit: number,
  ): Promise<AdvanceResult> {
    await this.#cancel(ref, agent, open);
    await this.#commitAt(ref, at, (fresh) =>
      ended(
        fresh,
        timeLimit(limit),
        open.map(({ call }) => this.#result(call.id, call.name, "aborted", TIMED_OUT)),
      ),
    );
    return CONTINUE;
  }

  /**
   * Steps a deferred call: fixes its reply address, runs `start`, then sleeps until its reply or its deadline. Where the
   * call is comes from the log, so a crash before `start` returned runs it again, with the same address.
   */
  async #deferred(
    ref: SessionRef,
    run: number,
    { call, defer, waiting, reply }: OpenCall,
    tool: DeferredDefinition,
    args: unknown,
    head: number,
    finish: (status: ResultEntry["status"], text: string) => Promise<AdvanceResult>,
  ): Promise<AdvanceResult> {
    if (reply !== undefined) return finish(reply.isError ? "error" : "ok", reply.text);
    if (defer === undefined) {
      const entry: Entry = { type: "defer", toolCallId: call.id, token: newToken(), until: now() + tool.timeoutMs };
      await this.#commitAt(ref, head, (fresh) => ({ doc: fresh, entries: [entry] }));
      return CONTINUE;
    }
    if (now() >= defer.until) return finish("error", NO_REPLY);
    // A reply starts the driver, which cuts this sleep short.
    if (waiting) return { kind: "sleep", ms: defer.until - now() };
    const controller = new AbortController();
    const unwatch = this.#watch(ref, run, controller);
    // Why the call failed, if it did.
    let failure: string | undefined;
    try {
      const context = await this.#deferredContext(ref, call, defer, controller.signal);
      // `portsFor` may resolve after the stop it ignored, and then `start` does not run.
      controller.signal.throwIfAborted();
      if (context instanceof PortsUnavailableError) failure = context.message;
      else await tool.start(args, context);
    } catch (error) {
      // A call the abort or the close stopped is ended by the abort's step, or by the next worker to step the session.
      if (controller.signal.aborted) return CONTINUE;
      failure = messageOf(error);
    } finally {
      unwatch();
      // A runtime that closed commits nothing more.
      this.#checkOpen(ref.scope);
    }
    if (failure !== undefined) return finish("error", failure);
    // A reply that landed while `start` ran moved the head, so the call does not wait, and the next step returns it.
    await this.#commitAt(ref, head, (fresh) => ({
      doc: fresh,
      entries: [{ type: "wait", toolCallId: call.id, until: defer.until }],
    }));
    return CONTINUE;
  }

  /**
   * Steps a delegate's call: makes its child session, owned by the call, then submits the task to it, then parks until
   * the child's run ends, whose idle step starts this session's driver again. The child is made with a request ID of
   * the call's, so a step that runs again finds the same child, and the submission has one too.
   */
  async #delegate(
    ref: SessionRef,
    doc: SessionDoc,
    { call, delegate }: OpenCall,
    tool: DelegateDefinition,
    task: string,
    finish: (status: ResultEntry["status"], text: string, details: ResultEntry["details"]) => Promise<AdvanceResult>,
  ): Promise<AdvanceResult> {
    const { agent } = tool;
    if (delegate === undefined) {
      const at = now();
      const child = await this.#store.create(ref.scope, {
        id: crypto.randomUUID(),
        doc: {
          createdAt: at,
          updatedAt: at,
          agent: agent.kind,
          parent: { sessionId: ref.sessionId, toolCallId: call.id },
          model: agent.model ?? doc.model,
          head: 0,
          active: false,
          queue: [],
          submissions: {},
        },
        requestId: `delegate:${ref.sessionId}:${call.id}`,
      });
      await this.#commitAt(ref, doc.head, (fresh) => ({
        doc: fresh,
        entries: [{ type: "delegate", toolCallId: call.id, sessionId: child.id, agent: agent.kind }],
      }));
      return CONTINUE;
    }
    const child: SessionRef = { scope: ref.scope, sessionId: delegate.sessionId };
    const details = { sessionId: delegate.sessionId, agent: delegate.agent };
    const stored = await this.#store.read(child.scope, child.sessionId);
    if (stored === undefined) return finish("error", `The child session ${delegate.sessionId} is gone`, details);
    const requestId = `delegate:${call.id}`;
    const { submissions, head } = stored.doc;
    const submitted = Object.hasOwn(submissions, requestId) ? submissions[requestId] : undefined;
    if (submitted === undefined) {
      await this.#submit(child, { text: task, requestId }, true);
      return CONTINUE;
    }
    const log = (await this.#store.entries(child.scope, child.sessionId, 0)).filter(({ seq }) => seq <= head);
    const answer = answerOf(log, submitted.submissionId, "The sub-agent");
    if (answer === undefined) {
      // The submission's commit may have landed and its start not run, as a retried `submit` starts the child again.
      if (stored.doc.active) await this.#start(child);
      return PARK;
    }
    return finish(answer.isError ? "error" : "ok", answer.text, details);
  }

  /** What a deferred call's `start` and `cancel` get, or the error that ends the call when its ports fail. */
  async #deferredContext(
    ref: SessionRef,
    call: ToolCall,
    defer: DeferEntry,
    signal: AbortSignal,
  ): Promise<DeferredContext<Ports> | PortsUnavailableError> {
    const ports = await this.#portsOf(ref, call, signal);
    if (ports instanceof PortsUnavailableError) return ports;
    return {
      ports,
      signal,
      scope: ref.scope,
      sessionId: ref.sessionId,
      toolCallId: call.id,
      // motoko-pi's request ID, so the work a call starts is the same on either runtime.
      requestId: `deferred:${scopeKey(ref.scope)}:${ref.sessionId}:${call.id}`,
      replyTo: { scope: ref.scope, sessionId: ref.sessionId, toolCallId: call.id, token: defer.token },
    };
  }

  /**
   * Aborts the child session of each delegate's call in `open`, and runs `cancel` for each deferred call whose address
   * may have gone out. A throw of `cancel` is reported.
   */
  async #cancel(ref: SessionRef, agent: AgentDefinition, open: readonly OpenCall[]): Promise<void> {
    for (const { delegate } of open) {
      if (delegate === undefined) continue;
      try {
        await this.#abort({ scope: ref.scope, sessionId: delegate.sessionId });
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
      }
    }
    for (const { call, defer } of open) {
      const tool = agent.tool(call.name);
      if (defer === undefined || tool?.kind !== "deferred" || tool.cancel === undefined) continue;
      const parsed = tool.parameters.safeParse(omitOfferedNulls(tool.jsonSchema.schema, call.arguments));
      if (!parsed.success) continue;
      const context = await this.#deferredContext(ref, call, defer, this.#closing.signal);
      if (context instanceof PortsUnavailableError) continue;
      try {
        await tool.cancel(parsed.data, context);
      } catch (error) {
        if (this.#closing.signal.aborted) throw error;
        this.#report({ ...ref, kind: "cancel_failed", toolCallId: call.id, error });
      }
    }
  }

  /**
   * The ports for a call, or the error that ends it when `portsFor` throws, which it reports. A throw once `signal`
   * aborted is the stop's, not a failure of the ports, so it goes to the caller as it came.
   */
  async #portsOf(ref: SessionRef, call: ToolCall, signal: AbortSignal): Promise<Ports | PortsUnavailableError> {
    const target: PortsTarget = { ...ref, toolCallId: call.id, toolName: call.name, signal };
    const options = this.#options;
    try {
      return options.portsFor === undefined ? options.ports : await options.portsFor(target);
    } catch (error) {
      if (signal.aborted) throw error;
      this.#report({ ...ref, kind: "ports_failed", toolCallId: call.id, error });
      return new PortsUnavailableError(call.name, error);
    }
  }

  #result(
    toolCallId: string,
    toolName: string,
    status: ResultEntry["status"],
    text: string,
    details?: ResultEntry["details"],
  ): ResultEntry {
    return { type: "result", toolCallId, toolName, status, text, ...(details !== undefined && { details }), at: now() };
  }

  #toolsOf(agent: AgentDefinition, doc: SessionDoc): ToolDefinition[] {
    const names = new Set(doc.tools ?? agent.tools.map((tool) => tool.name));
    return agent.tools.filter((tool) => names.has(tool.name));
  }

  async #models(scope: StorageScope): Promise<Models> {
    const options = this.#options;
    const source = options.modelsFor === undefined ? options.models : await options.modelsFor(scope);
    return typeof source === "function" ? source() : source;
  }

  /** Aborts `controller` once the run, when there is one, is aborted, the session deleted, or the runtime closed. */
  #watch(ref: SessionRef, run: number | undefined, controller: AbortController): () => void {
    const check = async () => {
      try {
        const stored = await this.#store.read(ref.scope, ref.sessionId);
        if (stored === undefined || (run !== undefined && stored.doc.abort === run)) controller.abort();
      } catch {
        // A read that failed decides nothing; the next notice reads again.
      }
    };
    const unsubscribe = this.#live.subscribe(topicOf(ref.scope, ref.sessionId), (notice) => {
      if (notice.type === "changed") void check();
    });
    const closed = () => controller.abort();
    this.#closing.signal.addEventListener("abort", closed, { once: true });
    void check();
    return () => {
      unsubscribe();
      this.#closing.signal.removeEventListener("abort", closed);
    };
  }

  /**
   * Commits `build`'s change if the session's log still ends at `head`, which is what the step was taken on. A change
   * of the document alone, such as an input queued meanwhile, is read again and built on. Resolves false when the log
   * moved on, the session is gone, or `build` declines.
   */
  async #commitAt(ref: SessionRef, head: number, build: (doc: SessionDoc) => Change | undefined): Promise<boolean> {
    return this.#commitWith(ref, (doc) => (doc.head === head ? build(doc) : undefined));
  }

  /** Commits what `build` makes of the session as it is, on a fresh read until it lands or `build` declines. */
  async #commitWith(ref: SessionRef, build: (doc: SessionDoc) => Change | undefined): Promise<boolean> {
    for (;;) {
      const stored = await this.#store.read(ref.scope, ref.sessionId);
      if (stored === undefined) return false;
      const change = build(stored.doc);
      if (change === undefined) return false;
      if (await this.#commit(ref, stored, change)) return true;
    }
  }

  async #commit(ref: SessionRef, stored: StoredSession, change: Change, restart = false): Promise<boolean> {
    const { doc, entries } = applied(stored.doc, change);
    if (!(await this.#store.commit(ref.scope, ref.sessionId, { version: stored.version, doc, entries }))) return false;
    this.#publish(ref, { type: "changed" });
    if (doc.active && (restart || !stored.doc.active)) await this.#start(ref);
    return true;
  }

  /** Runs `build` on the session as it is, and commits its change, again on a fresh read until the commit lands. */
  async #mutate<T>(ref: SessionRef, build: (read: Read) => Built<T> | Promise<Built<T>>): Promise<T> {
    for (;;) {
      this.#checkOpen(ref.scope);
      const stored = await this.#store.read(ref.scope, ref.sessionId);
      if (stored === undefined) throw new SessionNotFoundError(ref.sessionId);
      let log: Promise<LoggedEntry[]> | undefined;
      const { result, change, restart } = await build({
        stored,
        log: () => (log ??= this.#store.entries(ref.scope, ref.sessionId, 0)),
      });
      if (change === undefined) {
        if (restart === true && stored.doc.active) await this.#start(ref);
        return result;
      }
      if (await this.#commit(ref, stored, change, restart)) return result;
    }
  }

  async #start(ref: SessionRef): Promise<void> {
    if (this.#options.start !== undefined) await this.#options.start(ref);
    else this.#driver?.start(ref);
  }

  #publish(ref: SessionRef, notice: LiveNotice): void {
    const failed = (error: unknown) => this.#report({ ...ref, kind: "live_failed", error });
    try {
      void Promise.resolve(this.#live.publish(topicOf(ref.scope, ref.sessionId), notice)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  #report(report: DurableReport): void {
    try {
      this.#options.onReport?.(report);
    } catch {
      // The app's reporter failing reports nothing more.
    }
  }

  #meter(ref: SessionRef, purpose: DurableUsage["purpose"], message: AssistantMessage): void {
    const usage = usageOf(message);
    if (usage === undefined) return;
    try {
      this.#options.onUsage?.({
        ...ref,
        purpose,
        model: { provider: message.provider, modelId: message.model },
        usage,
      });
    } catch {
      // The app's meter failing changes nothing of the session's.
    }
  }

  #checkOpen(scope: StorageScope): void {
    if (this.#closing.signal.aborted) throw new InstanceClosedError(scope, "closed");
  }

  /** The agent a session runs: its instance's, or a child session's sub-agent. */
  #agentOf(scope: StorageScope, doc: SessionDoc): AgentDefinition {
    const kind = doc.agent ?? scope.kind;
    const agent = this.#agents.get(kind);
    if (agent === undefined) throw new TypeError(`The runtime serves no agent of kind \`${kind}\``);
    return agent;
  }

  #modelOf(agent: AgentDefinition, model: ModelRef | null | undefined): ModelRef {
    const resolved = model ?? agent.model ?? this.#options.defaultModel;
    if (resolved === undefined) {
      throw new TypeError(
        `A session of \`${agent.kind}\` needs a model: name one, or give the agent or the runtime one`,
      );
    }
    return resolved;
  }

  async #createSession(
    scope: StorageScope,
    agent: AgentDefinition,
    options: SessionOptions = {},
  ): Promise<SessionInfo> {
    this.#checkOpen(scope);
    if (options.maxTurns !== undefined) checkMaxTurns(options.maxTurns);
    const tiers = new Set(agent.tools.map((tool) => tool.tier));
    const at = now();
    const doc: SessionDoc = {
      createdAt: at,
      updatedAt: at,
      model: this.#modelOf(agent, options.model),
      ...(options.thinkingLevel !== undefined && { thinkingLevel: options.thinkingLevel }),
      ...(options.maxTurns !== undefined && { maxTurns: options.maxTurns }),
      ...(options.tools !== undefined && { tools: selectedTools(agent, options.tools) }),
      ...(options.requiresApproval !== undefined && {
        requiresApproval: storedRule(agent.kind, tiers, options.requiresApproval),
      }),
      ...(options.metadata !== undefined && { metadata: options.metadata }),
      head: 0,
      active: false,
      queue: [],
      submissions: {},
    };
    const stored = await this.#store.create(scope, {
      id: crypto.randomUUID(),
      doc,
      ...(options.requestId !== undefined && { requestId: options.requestId }),
    });
    return infoOf(stored);
  }

  #session(ref: SessionRef, agent: AgentDefinition): AgentSession {
    const read = async () => {
      this.#checkOpen(ref.scope);
      const stored = await this.#store.read(ref.scope, ref.sessionId);
      if (stored === undefined) throw new SessionNotFoundError(ref.sessionId);
      return stored;
    };
    return {
      id: ref.sessionId,
      submit: (input: SubmitInput) => this.#submit(ref, input),
      continue: async (input: ContinueInput) => {
        return this.#mutate<SubmitResult>(ref, ({ stored: { doc } }) => {
          if (doc.parent !== undefined) throw new SessionOwnedError(ref.sessionId);
          // A requestId such as `constructor` names a property every object inherits, so only an own one counts.
          const known = Object.hasOwn(doc.submissions, input.requestId) ? doc.submissions[input.requestId] : undefined;
          if (known !== undefined) return { result: known, restart: true };
          if (doc.run !== undefined) throw new SessionBusyError(ref.sessionId);
          const at = now();
          const result = { submissionId: crypto.randomUUID() };
          // The run starts at the inputs a failed run left waiting, or else on the context as it is.
          const taken = takeInputs(doc.queue, "start");
          return {
            result,
            change: {
              doc: {
                ...doc,
                updatedAt: at,
                queue: taken.queue,
                active: true,
                submissions: { ...doc.submissions, [input.requestId]: result },
              },
              entries:
                taken.entries.length > 0
                  ? taken.entries
                  : [{ type: "continue", at, submissionId: result.submissionId }],
            },
          };
        });
      },
      withdraw: (submissionId: string) =>
        this.#mutate<WithdrawResult>(ref, async ({ stored: { doc }, log }) => {
          if (doc.parent !== undefined) throw new SessionOwnedError(ref.sessionId);
          const asked = (input: { readonly submissionId: string; readonly ask?: true }) =>
            input.submissionId === submissionId && input.ask === true;
          if (doc.queue.some(asked) || (await log()).some(({ entry }) => entry.type === "user" && asked(entry))) {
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
          if (Object.values(doc.submissions).some((known) => known.submissionId === submissionId)) {
            return { result: { outcome: "settled" } };
          }
          throw new InvalidRequestError(`Submission ${submissionId} is not one of session ${ref.sessionId}'s`);
        }),
      events: (options?: EventsOptions) => this.#events(ref, options),
      approve: (decisions: readonly ApprovalDecision[]) =>
        this.#mutate<ApprovalOutcome[]>(ref, async ({ stored: { doc }, log }) => {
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
        }),
      reply: (input: ReplyInput) =>
        this.#mutate<ReplyResult>(ref, async ({ stored: { doc }, log }) => {
          const entries = await log();
          const { toolCallId } = input;
          const at = entries.findLastIndex(({ entry }) => entry.type === "defer" && entry.toolCallId === toolCallId);
          const defer = entries[at]?.entry;
          // A wrong token, a call that never waited, one that ended and one past its deadline are told apart nowhere.
          if (defer?.type !== "defer" || !sameToken(defer.token, input.token))
            throw new ReplyNotPendingError(toolCallId);
          const later = (type: Entry["type"]) =>
            entries
              .slice(at + 1)
              .some(({ entry }) => entry.type === type && "toolCallId" in entry && entry.toolCallId === toolCallId);
          if (later("reply")) return { result: { outcome: "already_replied" }, restart: true };
          if (later("result") || now() >= defer.until) throw new ReplyNotPendingError(toolCallId);
          const reply: Entry = { type: "reply", toolCallId, text: input.text, isError: input.isError ?? false };
          // The call may sleep toward its deadline, which the reply cuts short.
          return {
            result: { outcome: "applied" },
            change: { doc: { ...doc, active: true }, entries: [reply] },
            restart: true,
          };
        }),
      abort: () => this.#abort(ref),
      compact: (options: CompactOptions = {}) =>
        this.#mutate<void>(ref, ({ stored: { doc } }) => {
          if (doc.parent !== undefined) throw new SessionOwnedError(ref.sessionId);
          // A compaction asked for while one waits is that one.
          if (compacting(doc)) return { result: undefined, restart: true };
          const compaction: CompactionState = {
            status: "running",
            id: crypto.randomUUID(),
            reason: "manual",
            ...(options.instructions !== undefined && { instructions: options.instructions }),
          };
          // A step may sleep toward a retry, and the compaction runs before the step after it.
          return {
            result: undefined,
            change: { doc: { ...withCompaction(doc, compaction), active: true } },
            restart: true,
          };
        }),
      configure: (change: SessionChange) => {
        const tiers = new Set(agent.tools.map((tool) => tool.tier));
        if (change.maxTurns !== undefined && change.maxTurns !== null) checkMaxTurns(change.maxTurns);
        const tools =
          change.tools === undefined || change.tools === null ? change.tools : selectedTools(agent, change.tools);
        const rule =
          change.requiresApproval === undefined || change.requiresApproval === null
            ? change.requiresApproval
            : storedRule(agent.kind, tiers, change.requiresApproval);
        const model = change.model === undefined ? undefined : this.#modelOf(agent, change.model);
        return this.#mutate<void>(ref, ({ stored: { doc } }) => {
          if (doc.parent !== undefined) throw new SessionOwnedError(ref.sessionId);
          const { thinkingLevel, maxTurns, tools: current, requiresApproval, metadata, ...rest } = doc;
          // A field left out keeps its value, and null takes it away.
          const pick = <T>(value: T | null | undefined, kept: T | undefined) =>
            value === null ? undefined : (value ?? kept);
          const next = {
            thinkingLevel: pick(change.thinkingLevel, thinkingLevel),
            maxTurns: pick(change.maxTurns, maxTurns),
            tools: pick(tools, current),
            requiresApproval: pick(rule, requiresApproval),
            metadata: pick(change.metadata, metadata),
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
              },
            },
          };
        });
      },
      settings: async (): Promise<SessionSettings> => {
        const { doc } = await read();
        return {
          model: doc.model,
          thinkingLevel: doc.thinkingLevel ?? this.#options.thinkingLevel ?? "off",
          ...(doc.maxTurns !== undefined && { maxTurns: doc.maxTurns }),
          tools: this.#toolsOf(this.#agentOf(ref.scope, doc), doc).map((tool) => tool.name),
          ...(doc.requiresApproval !== undefined && { requiresApproval: doc.requiresApproval }),
          ...(doc.metadata !== undefined && { metadata: doc.metadata }),
        };
      },
      rename: (title: string | null) => {
        const refused = title === null ? undefined : refusedTitle(title);
        if (refused !== undefined) return Promise.reject(new InvalidRequestError(refused));
        return this.#mutate<SessionInfo>(ref, ({ stored }) => {
          if (stored.doc.parent !== undefined) throw new SessionOwnedError(ref.sessionId);
          const { title: _title, ...rest } = stored.doc;
          const named = title === null ? undefined : titleOf(title);
          const doc = { ...rest, ...(named !== undefined && { title: named }) };
          return { result: infoOf({ ...stored, doc }), change: { doc } };
        });
      },
      delete: async () => {
        const { doc } = await read();
        if (doc.parent !== undefined) throw new SessionOwnedError(ref.sessionId);
        await this.#delete(ref);
      },
    };
  }

  /** `submit`, which a child session takes only from its delegate's call, as `delegated`. */
  async #submit(ref: SessionRef, input: SubmitInput, delegated = false): Promise<SubmitResult> {
    const { replyTo } = input;
    const refused = replyTo === undefined ? undefined : refusedAsk(input, this.#options.deliverReply !== undefined);
    if (refused !== undefined) throw new InvalidRequestError(refused);
    return this.#mutate<SubmitResult>(ref, ({ stored: { doc } }) => {
      if (doc.parent !== undefined && !delegated) throw new SessionOwnedError(ref.sessionId);
      // A requestId such as `constructor` names a property every object inherits, so only an own one counts.
      const known = Object.hasOwn(doc.submissions, input.requestId) ? doc.submissions[input.requestId] : undefined;
      if (known !== undefined) return { result: known, restart: true };
      if (doc.run !== undefined && input.whenBusy === "reject") throw new SessionBusyError(ref.sessionId);
      const at = now();
      const submissionId = crypto.randomUUID();
      const queued: QueuedInput = {
        submissionId,
        text: input.text,
        whenBusy: input.whenBusy === "steer" ? "steer" : "queue",
        at,
        ...(input.metadata !== undefined && { metadata: input.metadata }),
        ...(replyTo !== undefined && { ask: true }),
      };
      let admitted: SessionDoc;
      let result: SubmitResult;
      if (replyTo !== undefined) {
        // An ask leaves the session's title and update time, and records where its answer goes, in this commit.
        result = { submissionId };
        const reply: PendingReply = { requestId: input.requestId, submissionId, to: replyTo };
        admitted = {
          ...doc,
          replies: [...(doc.replies ?? []), reply],
          submissions: { ...doc.submissions, [input.requestId]: result },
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
      // An input waits while a run is going. Otherwise it starts a run, behind the inputs a failed run left.
      if (doc.run !== undefined) return { result, change: { doc: { ...admitted, queue: [...doc.queue, queued] } } };
      const { entries, queue } = takeInputs([...doc.queue, queued], "start");
      return { result, change: { doc: { ...admitted, queue, active: true }, entries } };
    });
  }

  /**
   * Deletes the session and, before it, the child sessions of its delegates' calls, theirs first. A crash on the way
   * leaves the session, so deleting it again deletes the rest.
   */
  async #delete(ref: SessionRef): Promise<void> {
    const sessions = await this.#store.list(ref.scope);
    const remove = async (sessionId: string) => {
      for (const { id, doc } of sessions) if (doc.parent?.sessionId === sessionId) await remove(id);
      await this.#store.delete(ref.scope, sessionId);
      this.#publish({ scope: ref.scope, sessionId }, { type: "changed" });
    };
    await remove(ref.sessionId);
  }

  async #abort(ref: SessionRef): Promise<void> {
    return this.#mutate<void>(ref, ({ stored: { doc } }) => {
      // The driver delivers the answers of the asks the abort drops.
      const asks = doc.queue.some((input) => input.ask === true);
      if (doc.run === undefined) {
        if (doc.queue.length === 0) return { result: undefined };
        const change = { doc: { ...withoutQueue(doc), ...(asks && { active: true }) } };
        return { result: undefined, change, restart: asks };
      }
      if (doc.abort === doc.run && doc.queue.length === 0) return { result: undefined, restart: true };
      // A step may sleep toward a retry or a deadline, which the abort cuts short.
      return {
        result: undefined,
        change: { doc: { ...withoutQueue(doc), abort: doc.run, active: true } },
        restart: true,
      };
    });
  }

  /**
   * The session's events from committed entries, then live. Each read starts with the state the document holds, the
   * queue and a retry wait, then the entries the reader has not had, then the live events made on the newest of them.
   */
  async *#events(ref: SessionRef, options: EventsOptions = {}): AsyncGenerator<StreamItem> {
    this.#checkOpen(ref.scope);
    const from = options.from === undefined ? undefined : decodeCursor(String(options.from));
    if (options.from !== undefined && from?.session !== ref.sessionId)
      throw new InvalidCursorError(String(options.from));
    let delivered = from?.entry ?? 0;
    let run = typeof from?.run === "number" ? from.run : undefined;
    // A resumed reader's client holds state the server does not know, so its first read sends the state again.
    let shownQueue = from === undefined ? "[]" : undefined;
    let shownRetry = from === undefined ? "" : undefined;
    let shownCompaction = from === undefined ? "" : undefined;
    let dirty = true;
    let first = true;
    const pending: (LiveNotice & { type: "live" })[] = [];
    let wake: (() => void) | undefined;
    const notify = () => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };
    const unsubscribe = this.#live.subscribe(topicOf(ref.scope, ref.sessionId), (notice) => {
      if (notice.type === "changed") dirty = true;
      else pending.push(notice);
      notify();
    });
    const signals = [options.signal, this.#closing.signal].filter((signal) => signal !== undefined);
    for (const signal of signals) signal.addEventListener("abort", notify);
    const stopped = () => signals.some((signal) => signal.aborted);
    const at = (entry: number, event: AgentWireEvent): StreamItem => ({
      cursor: encodeCursor({ session: ref.sessionId, entry, ...(run !== undefined && { run }) }),
      event,
    });
    try {
      while (!stopped()) {
        if (dirty) {
          dirty = false;
          const stored = await this.#store.read(ref.scope, ref.sessionId);
          if (stored === undefined) {
            if (first) throw new SessionNotFoundError(ref.sessionId);
            return;
          }
          first = false;
          const { doc } = stored;
          const agent = this.#agentOf(ref.scope, doc);
          if (delivered > doc.head) {
            delivered = 0;
            run = undefined;
            shownQueue = shownRetry = shownCompaction = undefined;
            yield at(0, { type: "stream:reset" });
          }
          const entries = await this.#store.entries(ref.scope, ref.sessionId, delivered);
          for (const logged of entries) {
            if (logged.seq > doc.head) break;
            if (startsRun(logged.entry)) run = logged.seq;
            if (logged.entry.type === "end") run = undefined;
            const events = eventsOf(agent, logged);
            delivered = logged.seq;
            // Each event but an entry's last leaves the entry's events unfinished, so its cursor names the entry before.
            for (const [index, event] of events.entries())
              yield at(index === events.length - 1 ? delivered : delivered - 1, event);
          }
          delivered = Math.max(delivered, doc.head);
          // The queue and the retry are the document's at its head, so they follow the entries up to it, whose run ends
          // would otherwise clear them in the view.
          const items = doc.queue.map(({ submissionId, text, whenBusy }) => ({ submissionId, text, whenBusy }));
          const queue = JSON.stringify(items);
          if (queue !== shownQueue) {
            shownQueue = queue;
            yield at(delivered, { type: "queue", items });
          }
          const retry = doc.retry === undefined ? "" : String(doc.retry.at);
          if (retry !== shownRetry) {
            shownRetry = retry;
            yield at(
              delivered,
              doc.retry === undefined
                ? { type: "retry:end" }
                : { type: "retry:wait", error: doc.retry.error, at: doc.retry.at },
            );
          }
          // After the entries, so a compaction's summary comes before its end. A summary request sent again is the same
          // compaction, so its key leaves out the retry.
          const state = doc.compaction;
          const compaction =
            state === undefined ? "" : state.status === "running" ? `running ${state.id}` : `failed ${state.error}`;
          if (compaction !== shownCompaction) {
            shownCompaction = compaction;
            yield at(
              delivered,
              state?.status === "running"
                ? { type: "compaction:start", reason: state.reason }
                : state === undefined
                  ? { type: "compaction:end" }
                  : { type: "compaction:end", error: state.error },
            );
          }
        }
        while (pending.length > 0 && !dirty) {
          const notice = pending[0]!;
          if (notice.head > delivered) break;
          pending.shift();
          if (notice.head === delivered) yield at(delivered, notice.event);
        }
        if (!dirty && !stopped() && (pending.length === 0 || pending[0]!.head > delivered)) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    } finally {
      unsubscribe();
      for (const signal of signals) signal.removeEventListener("abort", notify);
    }
  }
}

type Ending = Omit<EndEntry, "type" | "at">;

/**
 * The inputs a run takes at a boundary, as pi-durable's one-at-a-time modes take them: the first steer, and, where a
 * run starts, the first queued input too, in the order they were submitted. Where a run starts, the first of them starts
 * it and the others join it. After a tool round, a steer joins the run going on.
 */
function takeInputs(queue: readonly QueuedInput[], at: "start" | "round"): { entries: Entry[]; queue: QueuedInput[] } {
  const steer = queue.findIndex((input) => input.whenBusy === "steer");
  const next = at === "start" ? queue.findIndex((input) => input.whenBusy === "queue") : -1;
  const taken = [steer, next].filter((index) => index !== -1).toSorted((a, b) => a - b);
  const entries = taken.map((index, order): Entry => {
    const input = queue[index]!;
    const joined = at === "round" ? "round" : order === 0 ? undefined : "start";
    return {
      type: "user",
      text: input.text,
      at: input.at,
      submissionId: input.submissionId,
      ...(joined !== undefined && { joined }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.ask === true && { ask: true }),
    };
  });
  return { entries, queue: queue.filter((_, index) => !taken.includes(index)) };
}

/**
 * The first ask whose run ended and whose delivery is due, with its answer, or else when the next delivery is due.
 * Undefined when no answer waits to be delivered.
 */
function nextReply(
  doc: SessionDoc,
  log: readonly LoggedEntry[],
):
  | { readonly pending: PendingReply; readonly answer: { readonly text: string; readonly isError: boolean } }
  | { readonly at: number }
  | undefined {
  let next: number | undefined;
  for (const pending of doc.replies ?? []) {
    const answer = pending.answer ?? answerOf(log, pending.submissionId, "The asked agent");
    if (answer === undefined) continue;
    const at = pending.failed?.at ?? 0;
    if (at <= now()) return { pending, answer };
    next = Math.min(next ?? at, at);
  }
  return next === undefined ? undefined : { at: next };
}

const withReplies = (doc: SessionDoc, replies: readonly PendingReply[]): SessionDoc => {
  const { replies: _replies, ...rest } = doc;
  return replies.length === 0 ? rest : { ...rest, replies };
};

/** The session with its queue dropped, and the asks it held answered as never answered. */
function withoutQueue(doc: SessionDoc): SessionDoc {
  const dropped = new Set(doc.queue.flatMap((input) => (input.ask === true ? [input.submissionId] : [])));
  const replies = (doc.replies ?? []).map((pending) =>
    dropped.has(pending.submissionId) ? { ...pending, answer: NEVER_ANSWERED } : pending,
  );
  return { ...withReplies(doc, replies), queue: [] };
}

/**
 * Ends the run going on after `before`. A run that answered, or that an abort stopped, hands its place to the inputs
 * waiting, which start the next run in the same commit; a failed run leaves them waiting for the next `submit` or
 * `continue`, as pi-durable's `afterFailedRun: "keep"` does.
 */
function ended(doc: SessionDoc, ending: Ending, before: readonly Entry[] = []): Change {
  // An abort that landed after the step read the session marks the run, so the run ends as aborted whatever ended it.
  if (doc.abort !== undefined && doc.abort === doc.run) ending = { reason: "aborted", code: "aborted" };
  const end: Entry = { type: "end", ...ending, at: now() };
  if (ending.reason !== "done" && ending.reason !== "aborted") return { doc, entries: [...before, end] };
  const { entries, queue } = takeInputs(doc.queue, "start");
  return { doc: { ...doc, queue }, entries: [...before, end, ...entries] };
}

/**
 * The session API on a `SessionStore`, for a server that runs its agents on its own durable engine. Each session's
 * work goes one step at a time through `advance`, which the app's driver calls, or the runtime's own loop in this
 * process when `start` is left out.
 */
export function createDurableRuntime<Ports>(options: DurableRuntimeOptions<Ports>): DurableRuntime {
  return new DurableEngine(options);
}
