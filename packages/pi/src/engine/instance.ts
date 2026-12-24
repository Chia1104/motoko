import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { configure, createRegistry, Harness } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Extension,
  HarnessOptions,
  Registry,
  Storage,
  TaskGraph,
  TaskId,
  ToolRegistration,
  Wake,
} from "@earendil-works/pi-durable";

import {
  agentsOf,
  assertScope,
  defineAgent,
  InstanceClosedError,
  isGated,
  listedStatus,
  MotokoRuntimeError,
  SessionNotFoundError,
  sessionModel,
  storedBudget,
  storedTools,
  untilAborted,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  EventsOptions,
  ImportResult,
  InstanceSnapshot,
  ModelRef,
  MotokoInstance,
  MotokoSession,
  PortsTarget,
  StateRefused,
  ReplyRetry,
  RuntimeImages,
  SessionInfo,
  SessionOptions,
  Spent,
  StorageScope,
  StoredToolSelection,
} from "@chia1104/motoko-core";
import { UNKNOWN_TIER } from "@chia1104/motoko-wire";
import type { MotokoEvent, RunStatus, StreamItem } from "@chia1104/motoko-wire";

import type { HostWake, Lease } from "../host.ts";
import { idFromNumber } from "../ids.ts";
import { nestedApprovalTimeoutOf } from "../options.ts";
import type { InstanceReport, PiReportKind, PiRuntimeOptions } from "../options.ts";

import { approveAuto, ruleOf } from "./approvals.ts";
import type { GateAuto } from "./approvals.ts";
import { askCourier } from "./asks.ts";
import type { Courier } from "./asks.ts";
import { agentExtensions } from "./bind.ts";
import { applyChangeOf, inputChanges, placedChanges } from "./changes.ts";
import type { InputChanges } from "./changes.ts";
import { appExtensions } from "./extensions.ts";
import type { AppExtensions } from "./extensions.ts";
import { imageHooks } from "./images.ts";
import { InstanceLifecycle } from "./lifecycle.ts";
import type { Clock, InstanceInspection, InstanceState } from "./lifecycle.ts";
import { ModelAccess } from "./models.ts";
import { Opened } from "./opened.ts";
import { Session } from "./session.ts";
import type { Serving, SessionHome } from "./session.ts";
import { infoOf, isJsonObject, keySession, SessionsDoc, withChildren } from "./sessions.ts";
import type { SessionRecord } from "./sessions.ts";
import { exportSessions, importSessions } from "./snapshot.ts";
import type { SnapshotHome } from "./snapshot.ts";
import type { ToolInfo } from "./transcriber.ts";
import { budgetGate, sessionsSpent } from "./usage.ts";
import { SessionWatches } from "./watch.ts";

const context = BACKGROUND_CONTEXT;

/** One named instance of the pi runtime, which is one open Harness over its scope's storage. */
export interface PiInstance extends MotokoInstance {
  readonly state: InstanceState;
  /**
   * Opens the instance now rather than at first use. Rejects with `LeaseHeldError`. With `closeIdleAfterMs` it may
   * close again once idle, and the next call reopens it.
   */
  open(): Promise<void>;
  /** For an `alarm` host whose alarm fired. Runs what is due and what a lost process left. */
  resume(): Promise<void>;
  /**
   * With `modelsFor`, resolves the instance's models again now, so the next model request of a run already going uses
   * them. It does nothing while the instance is not open, since its next open resolves them anyway. It also does
   * nothing with a static `models`.
   */
  refreshModels(): Promise<void>;
  /**
   * With `extensionsFor`, resolves the instance's app extensions again and puts them in place, so the next model
   * request offers their tools, also in a run already going. An extension with the name of an installed one replaces
   * it. One no longer listed is no longer selected but stays installed until the instance closes, so a task it started
   * still runs. It rejects and changes nothing where an open would fail, with a `TypeError` for their names. Refreshes
   * take effect one at a time, in call order. While the instance opens, it waits for the open. While the instance is
   * not open, it does nothing, since its next open resolves them anyway.
   */
  refreshExtensions(): Promise<void>;
  close(): Promise<void>;
}

/** What every instance of a runtime shares. */
export interface RuntimeCore {
  readonly options: PiRuntimeOptions<unknown>;
  readonly clock: Clock;
  /** How an ask's answer that failed to be delivered is tried again. */
  readonly replyRetry: ReplyRetry;
  /** The runtime's image store, and the reader every instance's model requests share. */
  readonly images: RuntimeImages | undefined;
  hold(instance: Instance): void;
  letGo(instance: Instance): void;
}

const ignore = (_error: unknown): void => undefined;

/** The session that owns each child session of `sessions`. */
const parentIn =
  (sessions: Readonly<Record<string, SessionRecord>>) =>
  (sessionId: string): string | undefined =>
    sessions[sessionId]?.parent?.sessionId;

const toollessAgent = (kind: string): AgentDefinition => defineAgent({ kind, instructions: "", tools: [] });

export class Instance implements PiInstance, SessionHome {
  readonly scope: StorageScope;
  readonly agent: AgentDefinition;
  readonly images: RuntimeImages | undefined;
  readonly #agents: ReadonlyMap<string, AgentDefinition>;
  readonly #options: PiRuntimeOptions<unknown>;
  readonly #replyRetry: ReplyRetry;
  readonly #lifecycle: InstanceLifecycle<Opened>;
  readonly #watches = new SessionWatches<Opened>({
    info: (opened, conversation) => this.#toolInfo(opened, conversation.id),
    report: (error) => this.#runtimeReport("listener_error", error),
    heard: (sessionId, event) => void this.#heard(sessionId, event),
  });
  /** Sessions a `deleteSession` is deleting: its abort settles their inputs, whose waits reject as deleted. */
  readonly #deleting = new Set<string>();
  #starting = 0;
  /** The agent's own tool registrations, which its extension holds once it is made. */
  #ownTools: ReadonlyMap<string, ToolRegistration> = new Map();
  /** Applies a queued input's `configure` at the end of the run going on. */
  readonly #changes: InputChanges;

  constructor(agent: AgentDefinition, name: string, runtime: RuntimeCore) {
    this.scope = Object.freeze({ kind: agent.kind, name });
    assertScope(this.scope);
    this.agent = agent;
    this.#agents = agentsOf([agent]);
    this.#options = runtime.options;
    this.images = runtime.images;
    this.#replyRetry = runtime.replyRetry;
    const { wake } = runtime.options.host;
    this.#lifecycle = new InstanceLifecycle({
      scope: this.scope,
      clock: runtime.clock,
      idleMs: runtime.options.closeIdleAfterMs,
      open: () => this.#open(),
      release: (opened) => this.#release(opened),
      wake: ({ harness }) => harness.wake(),
      arm: wake.kind === "alarm" ? (due) => this.#arm(wake, due) : undefined,
      report: (kind, error) => this.#runtimeReport(kind, error),
      hold: () => runtime.hold(this),
      letGo: () => runtime.letGo(this),
    });
    this.#changes = inputChanges(
      agent,
      applyChangeOf(agent, () => this.#ownTools),
      () => {
        const { settings } = runtime.options;
        return (typeof settings === "function" ? settings() : settings)?.followUpMode ?? "one-at-a-time";
      },
    );
  }

  get closed(): boolean {
    return this.#lifecycle.ended !== undefined;
  }

  get state(): InstanceState {
    return this.#lifecycle.state;
  }

  inspection(): InstanceInspection {
    return this.#lifecycle.inspection();
  }

  #report(report: InstanceReport) {
    try {
      this.#options.onReport?.(report);
    } catch (appError) {
      ignore(appError);
    }
  }

  #runtimeReport(kind: PiReportKind, error: unknown) {
    this.#report({ source: "runtime", scope: this.scope, kind, error });
  }

  /** Calls the app's `onEvent` at once, and reports its throw or, whenever it comes, its rejection. */
  async #heard(sessionId: string, event: MotokoEvent): Promise<void> {
    try {
      await this.#options.onEvent?.({ scope: this.scope, sessionId, event });
    } catch (error) {
      this.#runtimeReport("listener_error", error);
    }
  }

  #portsOf = (target: PortsTarget): unknown => {
    const { portsFor } = this.#options;
    return portsFor === undefined ? this.#options.ports : portsFor(target);
  };

  #portsFailed = (target: PortsTarget, error: unknown) => {
    const { sessionId, toolCallId, toolName } = target;
    this.#report({
      source: "runtime",
      scope: this.scope,
      kind: "ports_failed",
      sessionId,
      toolCallId,
      toolName,
      error,
    });
  };

  #stateRefused =
    (sessionId: string): StateRefused =>
    (state, error) =>
      this.#report({ source: "runtime", scope: this.scope, kind: "state_invalid", sessionId, state, error });

  /** What the gate asks the app's `autoApprove` with, and how it approves a call that `autoApprove` let run. */
  #gateAuto(harness: Promise<Harness>): GateAuto | undefined {
    const { autoApprove } = this.#options;
    if (autoApprove === undefined) return undefined;
    // Only these fields of the call go in the report: `autoApprove`'s call holds the app's data and a live signal.
    const failed = (
      { sessionId, toolCallId, toolName }: { sessionId: string; toolCallId: string; toolName: string },
      error: unknown,
    ) =>
      this.#report({
        source: "runtime",
        scope: this.scope,
        kind: "auto_approve_failed",
        sessionId,
        toolCallId,
        toolName,
        error,
      });
    return {
      scope: this.scope,
      stateRefused: this.#stateRefused,
      async check(call, api, callContext) {
        const { signal } = call;
        try {
          const approved = (await autoApprove(call, api, callContext)) === true;
          return signal.aborted ? undefined : approved;
        } catch (error) {
          if (signal.aborted) return undefined;
          failed(call, error);
          return false;
        }
      },
      approve(conversationId, taskId, call) {
        void harness
          .then((opened) => approveAuto(opened, conversationId, taskId, call.toolCallId))
          .catch((error: unknown) => failed({ sessionId: String(conversationId), ...call }, error));
      },
    };
  }

  #agentOf(opened: Opened, conversationId: ConversationId): AgentDefinition {
    const kind = opened.sessions?.sessions[String(conversationId)]?.agent;
    if (kind === undefined) return this.agent;
    return this.#agents.get(kind) ?? toollessAgent(kind);
  }

  #toolInfo(opened: Opened, conversationId: ConversationId): (name: string) => ToolInfo {
    return (name) => {
      const agent = this.#agentOf(opened, conversationId);
      const tool = opened.app.current.catalog.tool(agent.kind, name);
      return {
        label: tool.label,
        tier: tool.tier ?? UNKNOWN_TIER,
        gated: isGated(agent, tool, ruleOf(opened.sessions, conversationId)),
        answer: name === agent.answer?.name,
        delegate: agent.tool(name)?.kind === "delegate",
      };
    };
  }

  async #open(): Promise<Opened> {
    const { host } = this.#options;
    const lease = await host.lease(this.scope);
    const detach = new AbortController();
    // What the instance opens, for the hooks and tools of the runs its Harness starts before `Harness.open` resolves.
    const opening = Promise.withResolvers<Opened>();
    opening.promise.catch(() => undefined);
    let storage: Storage | undefined;
    let harness: Harness | undefined;
    try {
      this.#throwIfLeaseLost(lease);
      storage = await host.storage(this.scope, lease);
      const models = await this.#resolveModels();
      const app = { current: await this.#appExtensions() };
      const { registry, own, courier } = this.#buildRegistry(app, opening.promise);
      const selection = () => app.current.selectionOf(this.agent.kind, own);
      harness = await this.#openHarness(storage, models.forHarness, registry, selection, detach.signal);
      this.#throwIfEndedBeforeWriting();
      const opened = new Opened({
        harness,
        storage,
        lease,
        models: models.access,
        detach,
        tools: new Map((own.tools ?? []).map((tool) => [tool.name, tool])),
        registry,
        app,
        courier,
      });
      opening.resolve(opened);
      this.#endOnLostLeaseOrFailedHarness(opened);
      await opened.matchTools(this.agent);
      await this.#observeTaskGraph(harness);
      await this.#whileFollowingUnfinishedSessions(opened, () => this.#resumeWhatTheLastWriterLeft(opened));
      return opened;
    } catch (error) {
      opening.reject(error);
      detach.abort();
      this.#watches.closeAll();
      if (harness) await harness.close(context).catch(() => undefined);
      else await storage?.close(context).catch(() => undefined);
      await lease.release().catch(() => undefined);
      throw error;
    }
  }

  #throwIfLeaseLost(lease: Lease): void {
    if (lease.signal.aborted) throw new InstanceClosedError(this.scope, "lease_lost");
  }

  async #resolveModels(): Promise<{ readonly access?: ModelAccess; readonly forHarness: HarnessOptions["models"] }> {
    const options = this.#options;
    if (options.modelsFor === undefined) return { forHarness: options.models };
    const access = new ModelAccess(this.scope, options.modelsFor, (error) =>
      this.#runtimeReport("models_failed", error),
    );
    await access.refresh();
    return { access, forHarness: access.get };
  }

  #buildRegistry(
    app: { readonly current: AppExtensions },
    opening: Promise<Opened>,
  ): { registry: Registry; own: Extension; courier: Courier } {
    const harness = opening.then((opened) => opened.harness);
    harness.catch(() => undefined);
    const whileFollowing = async <T>(id: ConversationId, work: () => Promise<T>): Promise<T> => {
      const opened = await opening;
      return this.#watches.during(opened, await opened.conversation(String(id)), work);
    };
    const registry = createRegistry();
    const { own, subAgents } = agentExtensions(this.agent, {
      scope: this.scope,
      ports: this.#portsOf,
      portsFailed: this.#portsFailed,
      stateRefused: this.#stateRefused,
      app: () => app.current,
      nestedApprovalTimeoutMs: nestedApprovalTimeoutOf(this.#options),
      auto: this.#gateAuto(harness),
      budgetGate: budgetGate(harness),
      images: this.images,
      imageHooks: imageHooks({
        scope: this.scope,
        images: this.images,
        missing: (sessionId, ref) =>
          this.#report({ source: "runtime", scope: this.scope, kind: "image_missing", sessionId, ref }),
        readFailed: (sessionId, { ref, error }) =>
          this.#report({ source: "runtime", scope: this.scope, kind: "image_read_failed", sessionId, ref, error }),
      }),
      inputChanges: this.#changes.hooks,
      whileFollowing,
    });
    this.#ownTools = new Map((own.tools ?? []).map((tool) => [tool.name, tool]));
    for (const extension of [own, ...subAgents, ...app.current.installed]) registry.install(extension);
    registry.install(this.#changes.extension);
    const { courier, extension: asks } = askCourier({
      agent: this.agent,
      contexts: () => app.current.contextsOf(this.agent.kind),
      deliver: this.#options.deliverReply,
      retry: this.#replyRetry,
      failed: (failure) => this.#report({ source: "runtime", scope: this.scope, kind: "reply_failed", ...failure }),
      placed: (tx, conversationId) =>
        placedChanges(
          tx,
          conversationId,
          applyChangeOf(this.agent, () => this.#ownTools),
        ),
      whileFollowing,
    });
    registry.install(asks);
    return { registry, own, courier };
  }

  #openHarness(
    storage: Storage,
    models: HarnessOptions["models"],
    registry: Registry,
    selection: () => readonly Extension[],
    detach: AbortSignal,
  ): Promise<Harness> {
    const { settings, host } = this.#options;
    const telemetry = this.#options.telemetryFor?.(this.scope);
    const env = this.#options.envFor?.(this.scope);
    const { wake } = host;
    return Harness.open(
      storage,
      {
        ...(telemetry !== undefined && { telemetry }),
        ...(env !== undefined && { env }),
        models,
        registry,
        settings: () => ({
          ...(typeof settings === "function" ? settings() : settings),
          extensions: selection(),
        }),
        onReport: (report) => this.#report({ source: "pi", scope: this.scope, report }),
        ...(wake.kind === "alarm" && {
          onWake: (state) => {
            if (detach.aborted) return;
            this.#arm(wake, state).catch((error: unknown) => this.#runtimeReport("arm_failed", error));
          },
        }),
      },
      context,
    );
  }

  #throwIfEndedBeforeWriting(): void {
    const ended = this.#lifecycle.ended;
    if (ended !== undefined) throw new InstanceClosedError(this.scope, ended);
  }

  #endOnLostLeaseOrFailedHarness(opened: Opened): void {
    const { harness, lease, detach } = opened;
    lease.signal.addEventListener("abort", () => void this.#lifecycle.end("lease_lost"), {
      once: true,
      signal: detach.signal,
    });
    void harness.closed.then((end) => {
      if (end.kind !== "failed") return;
      opened.failed = true;
      if (!detach.signal.aborted) void this.#lifecycle.end("failed");
    });
  }

  async #observeTaskGraph(harness: Harness): Promise<void> {
    const blocked = new Set<TaskId>();
    const reportBlocked = (graph: TaskGraph) => {
      for (const task of Object.values(graph.tasks)) {
        if (task.blocked === undefined || blocked.has(task.id)) continue;
        blocked.add(task.id);
        const report: InstanceReport = {
          source: "runtime",
          scope: this.scope,
          kind: "task_blocked",
          sessionId: String(task.conversationId),
          taskKind: task.kind,
          reason: task.blocked,
        };
        // An observer of the task graph only records, so the app's handler runs once the graph's change is adopted.
        queueMicrotask(() => this.#report(report));
      }
    };
    const graph = await harness.observeTaskGraph(
      {
        advance: (call) => {
          this.#lifecycle.touch();
          if (call.kind === "value") reportBlocked(call.value);
        },
        end: () => undefined,
      },
      context,
    );
    reportBlocked(graph.value);
  }

  async #whileFollowingUnfinishedSessions(opened: Opened, work: () => Promise<void>): Promise<void> {
    const { harness } = opened;
    const { tasks } = await harness.inspect(context);
    const holds: (() => void)[] = [];
    try {
      const unfinished = new Set(tasks.flatMap((task) => task.record.conversationId ?? []));
      if (unfinished.size > 0) await opened.readSessions();
      for (const id of unfinished) {
        const conversation = await harness.conversation(id, context);
        if (!conversation) continue;
        const watch = this.#watches.of(opened, conversation);
        holds.push(watch.hold());
        await watch.ready;
      }
      await work();
    } finally {
      for (const release of holds) release();
    }
  }

  async #resumeWhatTheLastWriterLeft({ harness, lease }: Opened): Promise<void> {
    const { wake } = this.#options.host;
    if (wake.kind === "alarm") await this.#arm(wake, harness.wake());
    this.#throwIfLeaseLost(lease);
    harness.resume();
  }

  async #release(opened: Opened): Promise<void> {
    const { harness, lease, detach } = opened;
    detach.abort();
    this.#watches.closeAll();
    const erase = this.#options.host.erase;
    const usable = !opened.failed && !lease.signal.aborted;
    const doomed = erase === undefined || !usable ? [] : await this.#toErase(harness);
    let wake: Wake | undefined;
    try {
      wake = harness.wake();
    } catch {
      // A failed Harness throws `SessionFailed`. Released without a wake, the scope counts as unfinished.
    }
    await harness.close(context).catch((error: unknown) => this.#runtimeReport("close_failed", error));
    if (doomed.length > 0 && erase !== undefined && !lease.signal.aborted) {
      await erase
        .call(this.#options.host, this.scope, lease, doomed)
        .catch((error: unknown) => this.#runtimeReport("erase_failed", error));
    }
    await lease.release(wake).catch((error: unknown) => this.#runtimeReport("lease_release_failed", error));
  }

  async #toErase(harness: Harness): Promise<ConversationId[]> {
    try {
      const erasing = (await harness.snapshot(SessionsDoc, context))?.erasing ?? [];
      if (erasing.length === 0) return [];
      const left: ConversationId[] = [];
      for (const id of erasing) {
        const conversation = await harness.conversation(idFromNumber<ConversationId>(id), context);
        if (conversation !== undefined) left.push(conversation.id);
      }
      if (left.length < erasing.length) {
        const kept = new Set<number>(left);
        await harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          doc.erasing = doc.erasing.filter((id) => kept.has(id));
        }, context);
      }
      return left;
    } catch (error) {
      this.#runtimeReport("erase_failed", error);
      return [];
    }
  }

  /**
   * Arms an alarm host with `wake`, but `active` while a call that can start work is under way. pi-durable reports
   * that call's work only after the commit that starts it, so an idle wake armed before then, by another call done
   * meanwhile or by pi-durable as another run ends, would leave committed work that nothing wakes.
   */
  #arm(alarm: Extract<HostWake, { kind: "alarm" }>, wake: Wake): Promise<void> {
    return alarm.arm(this.scope, this.#starting > 0 ? { ...wake, active: true } : wake);
  }

  /**
   * Runs a call that can start work with an alarm host armed for it. The alarm is `active` from before the call until
   * it is done, so a process that dies while the call starts work is woken. Then it is armed with what is due, since
   * pi-durable reports only a change to its wake, and a call that started nothing changes none. Of calls that overlap,
   * the last one done arms what is due. A failure to arm after the call is reported, and the call stands.
   */
  async #armedFor<R>(harness: Harness, call: () => Promise<R>): Promise<R> {
    const { wake } = this.#options.host;
    if (wake.kind !== "alarm") return call();
    this.#starting += 1;
    let armed = false;
    try {
      await this.#arm(wake, { ...harness.wake(), active: true });
      armed = true;
      return await call();
    } finally {
      this.#starting -= 1;
      let due: Wake | undefined;
      try {
        due = armed ? harness.wake() : undefined;
      } catch {
        // A failed Harness throws `SessionFailed`. Its scope stays armed active, so it is woken to recover.
      }
      if (due !== undefined) {
        await this.#arm(wake, due).catch((error: unknown) => this.#runtimeReport("arm_failed", error));
      }
    }
  }

  get takesAsks(): boolean {
    return this.#options.deliverReply !== undefined;
  }

  get defaultModel(): ModelRef | undefined {
    return this.#options.defaultModel;
  }

  run<R>(call: (opened: Opened) => Promise<R>): Promise<R> {
    return this.#lifecycle.run(call);
  }

  async serving(opened: Opened, sessionId: string, own: boolean): Promise<Serving> {
    const conversation = await opened.conversation(sessionId);
    if (own) opened.refuseOwned(sessionId);
    const watched = <T>(work: () => Promise<T>) => this.#watches.during(opened, conversation, work);
    return {
      opened,
      conversation,
      agent: this.#agentOf(opened, conversation.id),
      watched,
      starting: (models, work) =>
        watched(async () => {
          if (models === "refresh") await opened.models?.refresh();
          return this.#armedFor(opened.harness, work);
        }),
    };
  }

  events(sessionId: string, options: EventsOptions | undefined): AsyncGenerator<StreamItem, void, undefined> {
    return this.#lifecycle.read((opened) => this.#stream(opened, sessionId, options));
  }

  async *#stream(opened: Opened, sessionId: string, options: EventsOptions | undefined) {
    const conversation = await opened.conversation(sessionId);
    yield* this.#watches.of(opened, conversation).read(options?.from, options?.signal, options?.live);
  }

  untilEnded<T>(work: Promise<T>): Promise<T> {
    const lifecycle = this.#lifecycle;
    // A Harness that closes rejects its waiters and reads with pi-durable's own errors.
    const closed = work.catch((error: unknown) => {
      const ended = lifecycle.ended;
      throw ended === undefined || error instanceof MotokoRuntimeError
        ? error
        : new InstanceClosedError(this.scope, ended);
    });
    const ended = () => new InstanceClosedError(this.scope, lifecycle.ended ?? "closed");
    return untilAborted(closed, lifecycle.endSignal, ended);
  }

  isDeleting(sessionId: string): boolean {
    return this.#deleting.has(sessionId);
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.run(async (opened) => {
      const { harness } = opened;
      const { conversation } = await this.serving(opened, sessionId, true);
      const deleting = withChildren(opened.sessions?.sessions ?? {}, sessionId);
      for (const id of deleting) this.#deleting.add(id);
      let deleted: number[];
      try {
        await this.#armedFor(harness, () => conversation.abort(context, { background: true }));
        deleted = await harness.commit(async (tx) => {
          const doc = await tx.doc(SessionsDoc);
          const ids = withChildren(doc.sessions, sessionId).map(Number);
          const erasing = new Set(doc.erasing);
          for (const id of ids) {
            delete doc.sessions[String(id)];
            if (!erasing.has(id)) doc.erasing.push(id);
          }
          return ids;
        }, context);
        await opened.readSessions();
      } finally {
        for (const id of deleting) this.#deleting.delete(id);
      }
      for (const id of deleted) this.#watches.close(idFromNumber<ConversationId>(id));
      await this.#eraseDeleted(opened, deleted);
    });
  }

  /**
   * Asks the host to erase the conversations of the sessions `delete` just removed, from the instance's open storage
   * with its lease held. They stay in the record of what to erase, which each close goes through again, so a
   * conversation the host skips, or fails to erase, is erased at a later close. pi-durable's Harness keeps the records
   * it read in memory, so it may read a conversation erased beside it as still there, until the instance reopens.
   */
  async #eraseDeleted(opened: Opened, deleted: readonly number[]): Promise<void> {
    const erase = this.#options.host.erase;
    if (erase === undefined || opened.failed || opened.lease.signal.aborted) return;
    const conversations = deleted.map((id) => idFromNumber<ConversationId>(id));
    await erase
      .call(this.#options.host, this.scope, opened.lease, conversations)
      .catch((error: unknown) => this.#runtimeReport("erase_failed", error));
  }

  heldStreams(): SessionWatches<Opened>["held"] {
    return this.#watches.held;
  }

  open(): Promise<void> {
    return this.#lifecycle.run(async () => undefined);
  }

  modelOf(requested: ModelRef | undefined): ModelRef {
    return sessionModel(this.agent, requested, this.#options.defaultModel);
  }

  createSession(options?: SessionOptions): Promise<SessionInfo> {
    let model: ModelRef;
    let tools: StoredToolSelection | undefined;
    let budget: SessionRecord["budget"];
    const metadata = options?.metadata;
    const requestId = options?.requestId;
    // A retry of a known request gets its session whatever the other options say, even ones a deploy has made invalid
    // since, so a refusal waits for the lookup.
    let refused: { readonly error: unknown } | undefined;
    try {
      model = this.modelOf(options?.model);
      if (options?.tools !== undefined) tools = storedTools(this.agent, options.tools);
      if (options?.budget !== undefined) budget = storedBudget(options.budget);
      if (metadata !== undefined && !isJsonObject(metadata)) throw new TypeError("`metadata` is not a JSON object");
    } catch (error) {
      if (requestId === undefined) return Promise.reject(error);
      refused = { error };
    }
    return this.#lifecycle.run(async (opened) => {
      const requiresApproval = options?.requiresApproval;
      const made = await opened.harness.commit(async (tx): Promise<{ id: string; created: boolean }> => {
        const doc = await tx.doc(SessionsDoc);
        if (requestId !== undefined) {
          for (const [id, record] of Object.entries(doc.sessions)) {
            if (record.requestId === requestId) return { id, created: false };
          }
        }
        if (refused !== undefined) throw refused.error;
        const rule = requiresApproval === undefined ? undefined : opened.storedRule(this.agent, requiresApproval);
        const createdAt = Date.now();
        const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
        // pi-durable refuses a `maxTurns` that is not an integer of 1 or more with a `RangeError` and fails the commit.
        await configure(tx, id, {
          model,
          ...(options?.thinkingLevel !== undefined && { thinkingLevel: options.thinkingLevel }),
          ...(options?.maxTurns !== undefined && { maxTurns: options.maxTurns }),
          ...(tools !== undefined && opened.toolsChange(this.agent, tools)),
        });
        await keySession(tx, id);
        const record: SessionRecord = {
          createdAt,
          updatedAt: createdAt,
          ...(rule !== undefined && { requiresApproval: rule }),
          ...(tools !== undefined && { tools }),
          ...(budget !== undefined && { budget }),
          ...(requestId !== undefined && { requestId }),
          ...(metadata !== undefined && { metadata }),
        };
        doc.sessions[String(id)] = record;
        if (tools !== undefined) doc.agentTools = opened.toolNames();
        return { id: String(id), created: true };
      }, context);
      const sessions = (await opened.readSessions())?.sessions ?? {};
      const record = sessions[made.id];
      if (record === undefined) throw new SessionNotFoundError(made.id);
      return infoOf(made.id, record, made.created ? "idle" : await this.statusOf(opened, made.id));
    });
  }

  listSessions(): Promise<SessionInfo[]> {
    return this.#lifecycle.run(async (opened) => {
      const sessions = (await opened.readSessions())?.sessions ?? {};
      const statuses = await this.#statuses(opened, Object.keys(sessions));
      return Object.entries(sessions)
        .flatMap(([id, record]) =>
          record.parent === undefined ? [infoOf(id, record, listedStatus(id, statuses, parentIn(sessions)))] : [],
        )
        .sort((a, b) => Number(a.id) - Number(b.id));
    });
  }

  async statusOf(opened: Opened, sessionId: string): Promise<RunStatus> {
    const sessions = opened.sessions?.sessions ?? {};
    const statuses = await this.#statuses(opened, withChildren(sessions, sessionId));
    return listedStatus(sessionId, statuses, parentIn(sessions));
  }

  /**
   * The status of each of `sessionIds` that runs or waits for a decision, read from its watch. pi-durable lists the
   * instance's live tasks in one read, and a session with none of them is idle, so its watch is not read.
   */
  async #statuses(opened: Opened, sessionIds: readonly string[]): Promise<Map<string, RunStatus>> {
    const { harness } = opened;
    const { tasks } = await harness.inspect(context);
    const live = new Set(tasks.flatMap((task) => task.record.conversationId ?? []));
    const wanted = new Set(sessionIds);
    const statuses = new Map<string, RunStatus>();
    await Promise.all(
      [...live].map(async (id) => {
        if (!wanted.has(String(id))) return;
        const conversation = await harness.conversation(id, context);
        if (conversation === undefined) return;
        const status = await this.#watches.status(opened, conversation);
        if (status !== "idle") statuses.set(String(id), status);
      }),
    );
    return statuses;
  }

  usage(): Promise<Spent> {
    return this.#lifecycle.run(async (opened) =>
      sessionsSpent(opened.harness, Object.keys((await opened.readSessions())?.sessions ?? {})),
    );
  }

  #snapshotHome(): SnapshotHome {
    return {
      scope: this.scope,
      agent: this.agent,
      agents: this.#agents,
      images: this.images,
      transcript: (opened, conversation) => this.#watches.transcript(opened, conversation),
    };
  }

  export(): Promise<InstanceSnapshot> {
    return this.#lifecycle.run((opened) => exportSessions(this.#snapshotHome(), opened));
  }

  import(snapshot: InstanceSnapshot): Promise<ImportResult> {
    return this.#lifecycle.run((opened) => importSessions(this.#snapshotHome(), opened, snapshot));
  }

  session(id: string): MotokoSession {
    return new Session(this, id);
  }

  resume(): Promise<void> {
    return this.#lifecycle.run(async ({ harness, models }) => {
      await models?.refresh();
      await this.#armedFor(harness, async () => harness.resume());
    });
  }

  async refreshModels(): Promise<void> {
    await this.#lifecycle.opened?.models?.refresh();
  }

  async refreshExtensions(): Promise<void> {
    const { state } = this;
    if (state !== "open" && state !== "opening") return;
    await this.#lifecycle.run(async (opened) => {
      const refresh = opened.refreshing.then(() => this.#refreshExtensions(opened));
      opened.refreshing = refresh.catch(() => undefined);
      await refresh;
    });
  }

  async #appExtensions(): Promise<AppExtensions> {
    const app = (await this.#options.extensionsFor?.(this.scope)) ?? [];
    return appExtensions(this.scope, this.#agents, app, this.#changes.wrapOnYield, this.images);
  }

  async #refreshExtensions(opened: Opened): Promise<void> {
    const app = await this.#appExtensions();
    opened.install(app);
  }

  async close(): Promise<void> {
    await this.#lifecycle.end("closed");
  }
}
