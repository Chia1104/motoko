import type { BlockedReason, HarnessOptions, Report } from "@earendil-works/pi-durable";

import type {
  AgentDefinition,
  DeliverReply,
  ImageStoreOptions,
  ModelRef,
  ModelsResolver,
  ModelsSource,
  PortsResolver,
  ReplyRetry,
  StorageScope,
} from "@chia1104/motoko-core";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import type { PiAutoApprove } from "./engine/approvals.ts";
import type { ReplyFailure } from "./engine/asks.ts";
import type { ExtensionsResolver } from "./engine/extensions.ts";
import type { RequestFailure } from "./engine/watch.ts";
import type { MotokoHost } from "./host.ts";

/**
 * Why the runtime itself reports: a session's commit it could not turn into events or a throw or rejection from
 * `onEvent`, a failed cleanup or host call, `modelsFor` failing for an instance, a reopen for a due sleep that failed,
 * or the host failing to erase deleted sessions, which the runtime tries again at the instance's next close.
 */
export type PiReportKind =
  | "listener_error"
  | "close_failed"
  | "lease_release_failed"
  | "arm_failed"
  | "models_failed"
  | "reopen_failed"
  | "erase_failed";

/**
 * A failure about one instance that fails no call of the app's. `source: "pi"` carries pi-durable's report exactly as
 * `HarnessOptions.onReport` received it, and `source: "runtime"` is the runtime's own. `ports_failed` names the tool
 * call whose ports `portsFor` could not resolve, and that call ended with an error result. `auto_approve_failed` names a
 * call whose `autoApprove` threw or rejected, which then waits for an operator, or whose approval it could not commit.
 * `reply_failed` names an ask whose reply `deliverReply` failed to deliver, or whose request had no reply address when
 * first submitted. A failed delivery is tried again unless `gaveUp`. `task_blocked` names a task that cannot run
 * on this open. Either no extension provides its definition, as `missing_task`, or the one that does cannot take over
 * its state, as `task_too_old` or `migration_failed`. The task keeps its session busy until an open provides the
 * definition again or the session is aborted. Each open reports a task once, whether it is blocked when the instance
 * opens or becomes blocked later. `image_missing` names an image the image store no longer holds, which the model read as
 * text instead, and `image_read_failed` one the store failed to give after its retries, which the model read as text
 * too. `state_invalid` names a state whose stored value its schema refuses, which read as its `initial`, with the
 * schema's `error`. `request_failed` is a model request its provider failed, or a compaction that got no summary for
 * another reason, with the provider's own `error`, which clients are not shown, and its `attempt` from 1. `gaveUp` is
 * false while the run or the compaction goes on, with the request sent again or, after an overflow, with a compaction.
 */
export type InstanceReport =
  | { readonly source: "pi"; readonly scope: StorageScope; readonly report: Report }
  | {
      readonly source: "runtime";
      readonly scope: StorageScope;
      readonly kind: PiReportKind;
      readonly error: unknown;
    }
  | {
      readonly source: "runtime";
      readonly scope: StorageScope;
      readonly kind: "ports_failed" | "auto_approve_failed";
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly error: unknown;
    }
  | {
      readonly source: "runtime";
      readonly scope: StorageScope;
      readonly kind: "task_blocked";
      readonly sessionId: string;
      readonly taskKind: string;
      readonly reason: BlockedReason;
    }
  | {
      readonly source: "runtime";
      readonly scope: StorageScope;
      readonly kind: "state_invalid";
      readonly sessionId: string;
      readonly state: string;
      readonly error: string;
    }
  | {
      readonly source: "runtime";
      readonly scope: StorageScope;
      readonly kind: "image_missing";
      readonly sessionId: string;
      readonly ref: string;
    }
  | {
      readonly source: "runtime";
      readonly scope: StorageScope;
      readonly kind: "image_read_failed";
      readonly sessionId: string;
      readonly ref: string;
      readonly error: unknown;
    }
  | ({ readonly source: "runtime"; readonly scope: StorageScope; readonly kind: "reply_failed" } & ReplyFailure)
  | ({
      readonly source: "runtime";
      readonly scope: StorageScope;
      readonly kind: "request_failed";
      readonly sessionId: string;
    } & RequestFailure);

/** An event of one of an instance's sessions, as `onEvent` hears it. */
export interface InstanceEvent {
  readonly scope: StorageScope;
  /** The session the event is of, which may be a child session. */
  readonly sessionId: string;
  readonly event: MotokoEvent;
}

interface PiRuntimeCommonOptions<Ports> {
  readonly agents: readonly AgentDefinition<Ports>[];
  readonly host: MotokoHost;
  /**
   * The app's image store, which keeps the bytes of a message's images and a model-issued tool call's images, so the
   * session's entries hold them by reference; how much of them the runtime keeps in memory; and how it retries the
   * store. Without it, the entries hold the images themselves.
   */
  readonly images?: ImageStoreOptions;
  /** The model of a new session that names none and whose agent names none. */
  readonly defaultModel?: ModelRef;
  /**
   * Failures that fail no call. They are the runtime's own and pi-durable's reports, such as a tool task that faulted
   * or a storage failure.
   */
  readonly onReport?: (report: InstanceReport) => void;
  /**
   * Hears every session's events as they are committed, child sessions' included, in each session's order, for as long
   * as this runtime has the instance open: what a reader that joined each session's stream live would read, whether or
   * not a session has one. It hears an event once and never again, so an event committed as the process died may go
   * unheard. Its events quote the errors of providers and tools, so one that goes on to a client goes through wire's
   * `publicEvent` first. The runtime waits for nothing it starts, and reports a throw or rejection as `listener_error`.
   */
  readonly onEvent?: (event: InstanceEvent) => void | Promise<void>;
  /**
   * Closes an instance once it has been idle this long, in ms. Its Harness closes, its lease is released and the
   * runtime lets it go. Any handle the app still holds reopens it at its next call. Idle means no call of the runtime's
   * under way on it, no event reader attached, no task that can run now or is running, and no sleep due within this
   * time. By default an instance stays open until `close()`.
   */
  readonly closeIdleAfterMs?: number;
  /**
   * How long a nested call waits at the approval gate for a decision, in ms, from when it first parks. With no decision
   * by then, it fails for the tool that made it with `No decision arrived in time.` By default it waits until it is
   * decided, as a call of the model's does. A nested call is one a tool makes through pi-durable's `executeTool()`,
   * such as a call from a code mode script. A code mode script parks while it waits, so it holds no process. Any other
   * tool awaits its nested call, so its invocation runs and the instance does not close idle meanwhile. An app with
   * such a tool sets a time.
   */
  readonly nestedApprovalTimeoutMs?: number;
  /**
   * pi-durable's `HarnessOptions.settings`, such as `progress`, passed to every instance's Harness. pi-durable reads
   * them at each use. The runtime sets `extensions` itself, because a session selects the app's extensions and its own
   * agent's.
   */
  readonly settings?: HarnessOptions["settings"];
  /**
   * The app's pi-durable extensions for one instance, from its scope. They hold tools, prompt sections, hooks and tasks
   * that use the app's resources. The runtime calls it each time the instance opens, before anything of it runs, and on
   * `refreshExtensions()`. A throw or rejection fails the open, or fails the refresh, which then changes nothing. Each
   * extension's tools carry the tiers its `tier` gives them. Its `agents` say which agents' sessions select it, and by
   * default only the instance's own agent's sessions do. By default there are no app extensions.
   */
  readonly extensionsFor?: ExtensionsResolver;
  /**
   * The telemetry of one instance, from its scope. It is pi-durable's `HarnessOptions.telemetry`, a pi-telemetry
   * `TelemetryContext` that receives the instance's content-free `pi.durable.*` spans and metrics. The runtime calls it
   * each time the instance opens. It defaults to pi-durable's, which records nothing.
   */
  readonly telemetryFor?: (scope: StorageScope) => NonNullable<HarnessOptions["telemetry"]>;
  /**
   * The execution environment of one instance, from its scope. It is pi-durable's `HarnessOptions.env`, which builds
   * the `ExecutionEnv` a tool call reads as `api.env`. pi-durable's `bash` runs in its `cwd`. The runtime calls it each
   * time the instance opens. By default there is none, so a tool that needs an environment fails its call.
   */
  readonly envFor?: (scope: StorageScope) => NonNullable<HarnessOptions["env"]>;
  /**
   * How the runtime reaches a reply address. When an ask's run ends, its answer goes to the asker's instance through
   * the app's way to reach that instance's home, such as the local runtime's `session.reply`, a client of the cluster
   * or a Durable Object's stub. Resolve once the reply was delivered or refused for good, and map `reply_not_pending`
   * and `session_not_found` to resolving. Reject to have it tried again later. Without it, `submit` refuses `replyTo`.
   */
  readonly deliverReply?: DeliverReply;
  /**
   * Decides a call that the session's rule or the agent's policy gates before an operator is asked, as core's
   * `AutoApprove` says. It reads the committed state of the call's session with `api` and `context`, such as a document
   * the app's tools keep. The gate asks it once a call and memoizes the answer on the call's task, and a throw or
   * rejection is reported as `auto_approve_failed` and asks the operator.
   */
  readonly autoApprove?: PiAutoApprove;
  /**
   * How an ask's answer that `deliverReply` failed to deliver is tried again: after `firstMs`, then twice as long each
   * time, up to `maxMs`, until `giveUpMs` after its first try, each failure reported as `reply_failed`. `giveUpMs` may
   * be `Infinity`. Each field left out takes core's `REPLY_RETRY`'s: from 1 s up to 5 min, for a day.
   */
  readonly replyRetry?: Partial<ReplyRetry>;
}

/**
 * Model access, either one `models` for every instance or `modelsFor`, resolved per instance from its scope so each
 * instance runs on its own caller's credentials.
 */
export type PiModelsOption =
  | {
      /** pi-ai model access for every instance, passed to pi-durable's `HarnessOptions.models` as is. */
      readonly models: ModelsSource;
      readonly modelsFor?: never;
    }
  | {
      /**
       * The model access of one instance, from its scope, which is what `models` would be for it. It may be async. The
       * runtime resolves it when the instance opens, also when it reopens after a restart or an idle close. It resolves
       * it again before every `submit`, `continue`, `approve`, `compact` and `resume`, and on `refreshModels()`.
       * pi-durable reads the newest result at each model request. A throw or rejection is reported as `models_failed`,
       * and every model request fails with `ModelsUnavailableError` until a later resolution succeeds.
       */
      readonly modelsFor: ModelsResolver;
      readonly models?: never;
    };

/** Ports, either one object for every tool call or `portsFor`, resolved for each call from where it runs. */
export type PiPortsOption<Ports> =
  | {
      /** Handed to every tool call as `context.ports`. */
      readonly ports: Ports;
      readonly portsFor?: never;
    }
  | {
      /**
       * The ports of one tool call, from its scope and session. The runtime resolves them right before the call
       * executes, after its approval, and again for a call that a restart reruns. It may be async. A failure fails
       * that call alone and is reported as `ports_failed`.
       */
      readonly portsFor: PortsResolver<Ports>;
      readonly ports?: never;
    };

export type PiRuntimeOptions<Ports> = PiRuntimeCommonOptions<Ports> & PiModelsOption & PiPortsOption<Ports>;
