import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

import type {
  AgentDefinition,
  AutoApprove,
  DeliverReply,
  ImageStoreOptions,
  ModelRef,
  ModelsResolver,
  ModelsSource,
  PortsResolver,
  ReplyRetry,
  StorageScope,
} from "@chia1104/motoko-core";
import type { ReplyAddress, Usage } from "@chia1104/motoko-wire";

import type { CompactionPolicy } from "./compaction.ts";
import type { SessionRef } from "./driver.ts";
import type { LiveChannel, SessionStore } from "./store.ts";

/**
 * A failure that fails no call of the app's. `advance_failed` is a throw of `advance` that the in-process loop will
 * call again. `live_failed` is a live channel's `publish` or unsubscribe that threw or rejected. `models_failed` and
 * `ports_failed` name a model request or a tool call that failed for it. `auto_approve_failed` is a throw or rejection
 * of `autoApprove`, whose call waits for an operator. `cancel_failed` is a throw of a deferred tool's `cancel`, after
 * which the call ends all the same. `usage_failed` is a throw of `onUsage`, which leaves that request unmetered.
 * `request_failed` is a model request its provider failed, or a compaction that got no summary for another reason, with
 * the provider's own `error`, which clients are not shown, and its `attempt` from 1. `gaveUp` is false while the run or
 * the compaction goes on, with the request sent again or, after an overflow, with a compaction.
 * `cleanup_failed` is a throw of pi-ai's `cleanupSessionResources`, which freed what this process kept for the
 * session's provider session. `state_invalid` names a state whose stored value its schema refuses, which read as its
 * `initial`, with the schema's `error`. `image_missing` names an image the image store no longer holds, and
 * `image_read_failed` one the store failed to give after its retries. The model read either as text. `reply_failed`
 * names an ask whose answer `deliverReply` failed to deliver at its `attempt`, from 1, the last once it `gaveUp`.
 */
export type DurableReport =
  | {
      readonly scope: StorageScope;
      readonly sessionId: string;
      readonly kind:
        | "advance_failed"
        | "live_failed"
        | "models_failed"
        | "ports_failed"
        | "auto_approve_failed"
        | "cancel_failed"
        | "usage_failed"
        | "cleanup_failed";
      readonly error: unknown;
      readonly toolCallId?: string;
    }
  | {
      readonly scope: StorageScope;
      readonly sessionId: string;
      readonly kind: "request_failed";
      readonly purpose: DurableUsage["purpose"];
      readonly model: ModelRef;
      readonly error: string;
      readonly attempt: number;
      readonly gaveUp: boolean;
    }
  | {
      readonly scope: StorageScope;
      readonly sessionId: string;
      readonly kind: "state_invalid";
      readonly state: string;
      readonly error: string;
    }
  | {
      readonly scope: StorageScope;
      readonly sessionId: string;
      readonly kind: "image_missing";
      readonly ref: string;
    }
  | {
      readonly scope: StorageScope;
      readonly sessionId: string;
      readonly kind: "image_read_failed";
      readonly ref: string;
      readonly error: unknown;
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
  /**
   * The app's image store, which keeps the bytes of a message's images and a tool result's images, so the session's
   * log holds them by reference; how much of them the runtime keeps in memory; and how it retries the store. Without
   * it, the log holds the images themselves.
   */
  readonly images?: ImageStoreOptions;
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
   * the wait before the first resend, which doubles each time, up to 60 s. Default: 3 times, from 2000 ms. Throws a
   * TypeError unless `maxRetries` is a whole number of 0 or more and `baseDelayMs` a number of milliseconds.
   */
  readonly retry?: { readonly maxRetries?: number; readonly baseDelayMs?: number };
  /**
   * Delivers an ask's answer to the address its asker gave. Resolve once the reply landed or was refused for good, as
   * `reply_not_pending` and `session_not_found` are, and reject to have it tried again later. Without it, `submit`
   * refuses `replyTo`.
   */
  readonly deliverReply?: DeliverReply;
  /**
   * Decides a call that the session's rule or the agent's policy gates before an operator is asked, as core's
   * `AutoApprove` says. The step that would park the call asks it, and a throw or rejection is reported as
   * `auto_approve_failed` and asks the operator.
   */
  readonly autoApprove?: AutoApprove;
  /**
   * How an ask's answer that `deliverReply` failed to deliver is tried again: after `firstMs`, then twice as long each
   * time, up to `maxMs`, until `giveUpMs` after its first try, each failure reported as `reply_failed`. `giveUpMs` may
   * be `Infinity`. Each field left out takes core's `REPLY_RETRY`'s: from 1 s up to 5 min, for a day.
   */
  readonly replyRetry?: Partial<ReplyRetry>;
  readonly onReport?: (report: DurableReport) => void;
  /** Gets the usage of each model request, to meter it. A throw is reported as `usage_failed`. */
  readonly onUsage?: (usage: DurableUsage) => void;
  /**
   * How many milliseconds a run may spend in model requests and tool calls, summed, before it ends with `time_limit`,
   * by the session's scope and the kind of the agent it runs. Waits for an operator, a reply or a child session do not
   * count. Undefined: no limit.
   */
  readonly maxRunMs?: (session: { readonly scope: StorageScope; readonly agent: string }) => number | undefined;
  /**
   * When a run compacts its context and how much of it a summary keeps, as pi-durable's compaction policy says. Each
   * field left out takes `COMPACTION_POLICY`'s: enabled, 16 384 tokens kept free for the answer, about 20 000 of the
   * newest kept as they are.
   */
  readonly compaction?: Partial<CompactionPolicy>;
  /**
   * How long a `wait` goes without reading the session when no `changed` notice comes, in ms, so a notice the live
   * channel lost delays it at most this. A shorter one finds a lost notice sooner; a longer one reads the store less
   * while many waits are open. Default: 10 000.
   */
  readonly waitRecheckMs?: number;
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
