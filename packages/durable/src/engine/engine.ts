import { retryDelayMs } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, ModelThinkingLevel, ToolCall } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";

import {
  agentsOf,
  backoffMs,
  enabledTools,
  holdsImageRefs,
  runtimeImages,
  InstanceClosedError,
  MAX_TIMEOUT_MS,
  ModelsUnavailableError,
  msOption,
  PortsUnavailableError,
  replyRetryOption,
  resolveImages,
  SessionNotFoundError,
  untilAborted,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  ApprovalCall,
  StateRefused,
  RuntimeImages,
  ModelRef,
  PortsTarget,
  ReplyRetry,
  StorageScope,
  ToolDefinition,
} from "@chia1104/motoko-core";

import { compactionOption } from "../compaction.ts";
import type { CompactionPolicy } from "../compaction.ts";
import type { AdvanceResult, SessionRef } from "../driver.ts";
import type { LoggedEntry } from "../log.ts";
import { current, usageOf } from "../log.ts";
import type { DurableReport, DurableRuntimeOptions, DurableUsage } from "../options.ts";
import { memoryLiveChannel, topicOf } from "../store.ts";
import type { LiveChannel, LiveNotice, SessionDoc, SessionStore, StoredSession } from "../store.ts";

import { applied } from "./doc.ts";
import type { Build, Change } from "./doc.ts";
import { providerSessions } from "./provider-sessions.ts";

export const CONTINUE: AdvanceResult = { kind: "continue" };
export const PARK: AdvanceResult = { kind: "park" };
export const DONE: AdvanceResult = { kind: "done" };

/** The runtime's own waits, in ms. */
export const TIMING = {
  /** A step's work whose read of its session failed reads again after `firstMs`, then twice as long, up to `maxMs`. */
  watchRetry: { firstMs: 100, maxMs: 5_000 },
  /** What the `waitRecheckMs` option defaults to. */
  recheckMs: 10_000,
  /** What the `retry` option defaults to. */
  retry: { maxRetries: 3, baseDelayMs: 2000 },
} as const;

/** What is left of a run's time limit. */
export interface TimeLeft {
  readonly limit: number;
  readonly left: number;
}

/**
 * A piece of a step's work that takes time: a model request, a tool call, a delivery. Its signal aborts when the run it
 * works for is aborted or has ended, when its session is deleted, when the runtime closes, and, once `limit` counts it,
 * when the run's time is up.
 */
export interface Work {
  readonly signal: AbortSignal;
  /**
   * Counts the run's time limit from now, of which `time` is what is left: the work stops once that has passed. Without
   * `time`, for a run without a limit, it counts nothing.
   */
  limit(time: TimeLeft | undefined): void;
  /** Whether the run's time limit is what stopped it. */
  timedOut(): boolean;
  /** The milliseconds of the run's time limit it took since `limit`, or 0 for a run without one. */
  spent(): number;
  /**
   * Reads the session now, before the work sends what cannot be taken back, and stops the work as the watch would,
   * whether or not a notice of the change came, and, with `head`, when the session's log is no longer at it. Unlike the
   * watch's own reads, a read that fails rejects, so the step throws and its driver calls it again; and a read that
   * hangs is left as soon as the work stops otherwise, rejecting with the signal's reason.
   */
  recheck(head?: number): Promise<void>;
  /** Stops watching for a reason to stop. */
  end(): void;
}

export type Model = NonNullable<ReturnType<Models["getModel"]>>;

/**
 * `receive` as a listener until `stop` silences it, which says whether it still listened. Closures made in one scope
 * keep all of that scope alive, so it is made in a scope of its own: a listener the live channel keeps after a failed
 * unsubscribe holds only `receive`, and nothing once stopped, never the engine.
 */
function stoppable(receive: ((notice: LiveNotice) => void) | undefined) {
  return {
    listener: (notice: LiveNotice) => receive?.(notice),
    stop: () => {
      const listening = receive !== undefined;
      receive = undefined;
      return listening;
    },
  };
}

/** What every step, call and reader of the runtime works with: the app's options, the store and the live channel. */
export class Engine {
  readonly options: DurableRuntimeOptions<unknown>;
  /** Every agent the runtime runs, sub-agents included, by kind. */
  readonly agents: ReadonlyMap<string, AgentDefinition>;
  readonly store: SessionStore;
  readonly live: LiveChannel;
  /** The image store, its retries and its reader, when the runtime has one. */
  readonly images: RuntimeImages | undefined;
  /** How an ask's answer that failed to be delivered is tried again. */
  readonly replyRetry: ReplyRetry;
  /** When a run compacts its context, and how much of it a summary keeps. */
  readonly compaction: CompactionPolicy;
  /** How long a `wait` goes without reading the session when no notice comes. */
  readonly waitRecheckMs: number;
  /** Aborts once the runtime closes. */
  readonly closing = new AbortController();
  readonly #start: (ref: SessionRef) => void | Promise<void>;

  constructor(options: DurableRuntimeOptions<unknown>, start: (ref: SessionRef) => void | Promise<void>) {
    this.options = options;
    this.agents = agentsOf(options.agents);
    this.store = options.store;
    this.live = options.live ?? memoryLiveChannel();
    this.images = options.images === undefined ? undefined : runtimeImages(options.images);
    this.replyRetry = replyRetryOption(options.replyRetry);
    this.compaction = compactionOption(options.compaction);
    this.waitRecheckMs = msOption("waitRecheckMs", options.waitRecheckMs, TIMING.recheckMs, 1);
    this.#start = start;
  }

  /**
   * `messages` for one model request, each image held by reference read from the image store. One the store no longer
   * holds, or any when the runtime has no image store, is read as text and reported as `image_missing`; one the store
   * fails to give after its retries is read as text too, and reported as `image_read_failed`, so the request is made.
   * Rejects with `signal`'s reason once it aborts.
   */
  async resolveImages(ref: SessionRef, messages: Message[], signal: AbortSignal): Promise<Message[]> {
    const { images } = this;
    if (!holdsImageRefs(messages)) return messages;
    const resolved = await resolveImages(messages, async (image) => images?.reader.read(ref.scope, image), signal);
    for (const missing of resolved.missing) this.report({ ...ref, kind: "image_missing", ref: missing });
    for (const { ref: image, error } of resolved.failed) {
      this.report({ ...ref, kind: "image_read_failed", ref: image, error });
    }
    return resolved.messages;
  }

  checkOpen(scope: StorageScope): void {
    if (this.closing.signal.aborted) throw new InstanceClosedError(scope, "closed");
  }

  /** Starts the session's driver. */
  async start(ref: SessionRef): Promise<void> {
    await this.#start(ref);
  }

  agentOf(scope: StorageScope, doc: SessionDoc): AgentDefinition {
    const kind = doc.agent ?? scope.kind;
    const agent = this.agents.get(kind);
    if (agent === undefined) throw new TypeError(`The runtime serves no agent of kind \`${kind}\``);
    return agent;
  }

  /** The agent's tools the session offers the model, in the agent's order, as its selection leaves them now. */
  toolsOf(agent: AgentDefinition, doc: SessionDoc): ToolDefinition[] {
    const names = new Set(enabledTools(agent, doc.tools));
    return agent.tools.filter((tool) => names.has(tool.name));
  }

  /** The tools a session offers the model: its agent's it may use, then the agent's `answer`, which every session offers. */
  offeredOf(agent: AgentDefinition, doc: SessionDoc): ToolDefinition[] {
    return [...this.toolsOf(agent, doc), ...(agent.answer === undefined ? [] : [agent.answer])];
  }

  thinkingLevel(doc: SessionDoc): ModelThinkingLevel {
    return doc.thinkingLevel ?? this.options.thinkingLevel ?? "off";
  }

  /** The session's entries after seq `after`, as the runtime reads them now: every read of a log goes through it. */
  async log(ref: SessionRef, after: number): Promise<LoggedEntry[]> {
    return (await this.store.entries(ref.scope, ref.sessionId, after)).map(current);
  }

  /** The session's entries from seq `from` up to the document's head. */
  async entries(ref: SessionRef, doc: SessionDoc, from: number): Promise<LoggedEntry[]> {
    if (from > doc.head) return [];
    return (await this.log(ref, from - 1)).filter(({ seq }) => seq <= doc.head);
  }

  /** What is left of the time limit of the session's run, or `undefined` for a run without one. */
  timeLeft(ref: SessionRef, doc: SessionDoc): TimeLeft | undefined {
    const limit = this.options.maxRunMs?.({ scope: ref.scope, agent: doc.agent ?? ref.scope.kind });
    return limit === undefined ? undefined : { limit, left: limit - (doc.worked ?? 0) };
  }

  /**
   * The session's model, or why no request can be made of it: its provider and id when the models have none such, or
   * the message of a `modelsFor` that failed, which is reported as `models_failed`.
   */
  async modelFor(
    ref: SessionRef,
    doc: SessionDoc,
  ): Promise<
    | { readonly models: Models; readonly model: Model }
    | { readonly missing: ModelRef }
    | { readonly unavailable: string }
  > {
    const { options } = this;
    let models: Models;
    try {
      const source = options.modelsFor === undefined ? options.models : await options.modelsFor(ref.scope);
      models = typeof source === "function" ? source() : source;
    } catch (error) {
      this.report({ ...ref, kind: "models_failed", error });
      return { unavailable: new ModelsUnavailableError(ref.scope, error).message };
    }
    const model = models.getModel(doc.model.provider, doc.model.modelId);
    return model === undefined ? { missing: doc.model } : { models, model };
  }

  /** The wait before a failed model request's resend number `attempt`, or `undefined` once it is not sent again. */
  retryDelay(attempt: number): number | undefined {
    const { retry } = this.options;
    if (attempt > (retry?.maxRetries ?? TIMING.retry.maxRetries)) return undefined;
    return retryDelayMs({ baseDelayMs: retry?.baseDelayMs ?? TIMING.retry.baseDelayMs }, attempt);
  }

  /**
   * The ports of a tool call, or the `PortsUnavailableError` its call ends with when `portsFor` fails, which is
   * reported as `ports_failed`.
   */
  async portsOf(ref: SessionRef, call: ToolCall, signal: AbortSignal): Promise<unknown> {
    const target: PortsTarget = { ...ref, toolCallId: call.id, toolName: call.name, signal };
    const { options } = this;
    try {
      return options.portsFor === undefined ? options.ports : await options.portsFor(target);
    } catch (error) {
      if (signal.aborted) throw error;
      this.report({ ...ref, kind: "ports_failed", toolCallId: call.id, error });
      return new PortsUnavailableError(call.name, error);
    }
  }

  /** Reports a state of the session whose stored value its schema refuses. */
  stateRefused(ref: SessionRef): StateRefused {
    return (state, error) => this.report({ ...ref, kind: "state_invalid", state, error });
  }

  /**
   * Whether the app's `autoApprove` lets a call run without an operator: `false` without one, and for one that throws
   * or rejects, which is reported as `auto_approve_failed`.
   */
  async autoApproved(call: Omit<ApprovalCall, "signal">, ref: SessionRef, signal: AbortSignal): Promise<boolean> {
    const { autoApprove } = this.options;
    if (autoApprove === undefined) return false;
    try {
      return (await autoApprove({ ...call, signal })) === true;
    } catch (error) {
      if (signal.aborted) throw error;
      this.report({ ...ref, kind: "auto_approve_failed", toolCallId: call.toolCallId, error });
      return false;
    }
  }

  /** Starts a piece of work for the session's run `run`, or for the session whatever it runs. */
  work(ref: SessionRef, run: number | undefined): Work {
    const controller = new AbortController();
    let watching = false;
    let failures = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // The work goes on while its session is there and, for work of a run, while that run goes and is not aborted: an
    // abort's run may end, which clears the abort with it, before the work reads it, on another worker.
    const going = (stored: StoredSession | undefined) =>
      stored !== undefined && (run === undefined || (stored.doc.run === run && stored.doc.abort !== run));
    const check = async () => {
      try {
        const stored = await this.store.read(ref.scope, ref.sessionId);
        failures = 0;
        if (!going(stored)) controller.abort();
      } catch {
        if (!watching || controller.signal.aborted || retry !== undefined) return;
        const ms = backoffMs(TIMING.watchRetry, failures++);
        retry = setTimeout(() => {
          retry = undefined;
          void check();
        }, ms);
      }
    };
    const unsubscribe = this.subscribe(ref, (notice) => {
      if (watching && notice.type === "changed") void check();
    });
    // The work watches once it subscribed: the read below covers a notice the channel gave as it subscribed, and a
    // subscribe that threw after giving one leaves nothing reading the session.
    watching = true;
    const closed = () => controller.abort();
    this.closing.signal.addEventListener("abort", closed, { once: true });
    // A step the runtime's close reached before it watched stops all the same.
    if (this.closing.signal.aborted) closed();
    void check();
    let started: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    return {
      signal: controller.signal,
      limit: (time) => {
        if (time === undefined) return;
        started = Date.now();
        // A time limit with more left than a timer's longest delay is checked at the run's next step instead.
        if (time.left > MAX_TIMEOUT_MS) return;
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, time.left);
      },
      timedOut: () => timedOut,
      spent: () => (started === undefined ? 0 : Date.now() - started),
      recheck: async (head) => {
        const stored = await untilAborted(this.store.read(ref.scope, ref.sessionId), controller.signal);
        if (!going(stored) || (head !== undefined && stored?.doc.head !== head)) controller.abort();
      },
      end: () => {
        watching = false;
        clearTimeout(retry);
        clearTimeout(timer);
        unsubscribe();
        this.closing.signal.removeEventListener("abort", closed);
      },
    };
  }

  /**
   * Counts a model request that gives pi-ai the session's provider session id `id` as in flight, until the function it
   * returns is called once the request returns (`ProviderSessions`).
   */
  sending(ref: SessionRef, id: string): () => void {
    return providerSessions.sending(this, ref, id);
  }

  /**
   * Frees what pi-ai keeps for a deleted session, by its provider session id `id`, once no request for it is in flight.
   * Without `id`, it frees the one the runtime sent the session's requests under, if any.
   */
  deleted(ref: SessionRef, id?: string): void {
    providerSessions.deleted(this, ref, id);
  }

  /** Lets go of every provider session the runtime holds, as it closes, freeing those no other runtime holds. */
  releaseAll(): void {
    providerSessions.closed(this);
  }

  /** Commits what `build` makes of the session, if the session is still at `head`. Resolves whether it committed. */
  commitAt(ref: SessionRef, head: number, build: (doc: SessionDoc) => Change | undefined): Promise<boolean> {
    return this.commitWith(ref, (doc) => (doc.head === head ? build(doc) : undefined));
  }

  /**
   * Commits what `build` makes of the session as it is now, building again when another commit came first. Resolves
   * false when `build` makes nothing or the session is gone.
   */
  async commitWith(ref: SessionRef, build: (doc: SessionDoc) => Change | undefined): Promise<boolean> {
    for (;;) {
      const stored = await this.store.read(ref.scope, ref.sessionId);
      if (stored === undefined) return false;
      const change = build(stored.doc);
      if (change === undefined) return false;
      if (await this.#commit(ref, stored, change)) return true;
    }
  }

  /**
   * Runs one of the app's calls on the session: commits what `build` makes of it, building again when another commit
   * came first, and resolves the call's result. Throws `SessionNotFoundError` for a session that is gone.
   */
  async mutate<T>(ref: SessionRef, build: Build<T>): Promise<T> {
    for (;;) {
      this.checkOpen(ref.scope);
      const stored = await this.store.read(ref.scope, ref.sessionId);
      if (stored === undefined) throw new SessionNotFoundError(ref.sessionId);
      let log: Promise<LoggedEntry[]> | undefined;
      const { result, change, restart } = await build({
        stored,
        log: () => (log ??= this.log(ref, 0)),
      });
      if (change === undefined) {
        if (restart === true && stored.doc.active) await this.start(ref);
        return result;
      }
      if (await this.#commit(ref, stored, change, restart)) return result;
    }
  }

  async #commit(ref: SessionRef, stored: StoredSession, change: Change, restart = false): Promise<boolean> {
    const { doc, entries } = applied(stored.doc, change);
    const { children } = change;
    const commit = { version: stored.version, doc, entries, ...(children !== undefined && { children }) };
    if (!(await this.store.commit(ref.scope, ref.sessionId, commit))) return false;
    this.publish(ref, { type: "changed" });
    if (doc.active && (restart || !stored.doc.active)) await this.start(ref);
    return true;
  }

  /**
   * Gives `listener` the session's notices from the live channel, until the function it returns is called. That
   * function stops the listener before it unsubscribes, so the listener hears nothing more even when the channel fails
   * to let it go, and calling it again does nothing. A `subscribe` of the channel that throws throws here too, with the
   * listener stopped, so a listener the channel kept as it threw hears nothing.
   */
  subscribe(ref: SessionRef, listener: (notice: LiveNotice) => void): () => void {
    const watch = stoppable(listener);
    let unsubscribe: () => void | Promise<void>;
    try {
      unsubscribe = this.live.subscribe(topicOf(ref.scope, ref.sessionId), watch.listener);
    } catch (error) {
      watch.stop();
      throw error;
    }
    return () => {
      if (watch.stop()) this.#onLive(ref, unsubscribe);
    };
  }

  publish(ref: SessionRef, notice: LiveNotice): void {
    this.#onLive(ref, () => this.live.publish(topicOf(ref.scope, ref.sessionId), notice));
  }

  /** Calls the live channel through `call`, reporting a throw or a rejection as `live_failed` instead of failing. */
  #onLive(ref: SessionRef, call: () => void | Promise<void>): void {
    const failed = (error: unknown) => this.report({ ...ref, kind: "live_failed", error });
    try {
      void Promise.resolve(call()).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  report(report: DurableReport): void {
    try {
      this.options.onReport?.(report);
    } catch {
      // The app's reporter failing reports nothing more.
    }
  }

  /** Reports the usage of a model request to the app, which meters it. */
  meter(ref: SessionRef, purpose: DurableUsage["purpose"], message: AssistantMessage): void {
    const usage = usageOf(message);
    if (usage === undefined) return;
    try {
      this.options.onUsage?.({
        ...ref,
        purpose,
        model: { provider: message.provider, modelId: message.model },
        usage,
      });
    } catch (error) {
      this.report({ ...ref, kind: "usage_failed", error });
    }
  }
}
