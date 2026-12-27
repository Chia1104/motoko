import type { Wake } from "@earendil-works/pi-durable";
import { LifecycleCapability } from "agents/lifecycle";
import type { LifecycleJobContext, LifecycleJobOutcome, WSMessage } from "agents/lifecycle";

import { backoffMs, scopeKey } from "@chia1104/motoko-core";
import type { AgentDefinition, StorageScope } from "@chia1104/motoko-core";
import { createPiRuntime } from "@chia1104/motoko-pi";
import type {
  MotokoHost,
  PiInstance,
  PiRuntime,
  PiModelsOption,
  PiRuntimeOptions,
  PiPortsOption,
  MotokoStore,
} from "@chia1104/motoko-pi";
import type { PresentEvent } from "@chia1104/motoko-wire";

import { MotokoSockets } from "./socket.ts";
import type { MotokoAuthorize, MotokoConnections, MotokoSessionOptions } from "./socket.ts";
import { durableObjectStore } from "./store.ts";
import { WakeLoop, wakeTimingOption } from "./wake.ts";
import type { WakeTiming } from "./wake.ts";

/**
 * What `MotokoCapability` takes: the one agent the object runs, the other options of `createPiRuntime`, optionally its
 * store, and the connections to serve its socket protocol on. `images.cacheBytes` defaults to
 * `OBJECT_IMAGE_CACHE_BYTES` here.
 */
export type MotokoCapabilityOptions<Ports> = Omit<
  PiRuntimeOptions<Ports>,
  "agents" | "host" | keyof PiModelsOption | keyof PiPortsOption<Ports>
> &
  PiModelsOption &
  PiPortsOption<Ports> & {
    /** The agent this object runs. Its instance is the one named after the object. */
    readonly agent: AgentDefinition<Ports>;
    /** Default: `durableObjectStore`, the object's own SQLite database. */
    readonly store?: MotokoStore;
    /**
     * The object's connections, to serve Motoko's socket protocol on beside the app's own frames. They are the `Agent`
     * itself, or the `WebSockets` capability of a plain Durable Object. Without them the capability claims no frame.
     */
    readonly connections?: MotokoConnections;
    /**
     * Runs before every call on `connections`, after its params parse and after the SDK's readonly mark lets it
     * through. On `false` the call is answered `forbidden` and runs nothing. A throw is reported and answered
     * `internal`.
     */
    readonly authorize?: MotokoAuthorize;
    /**
     * What a session `createSession` on `connections` makes runs with, as the object chooses it; a call carries only its
     * request ID. Asked for each such call, a retry's too. Default: the agent's and the runtime's defaults.
     */
    readonly sessionOptions?: MotokoSessionOptions;
    /**
     * What a client on `connections` reads of an event, for each event it follows. Default: wire's `publicEvent`, which
     * tells an error that quotes a provider, a tool or the object in Motoko's own words. One that throws is reported and
     * ends the follow with `internal`.
     */
    readonly present?: PresentEvent;
    /**
     * How the wake job waits on the instance's work: at most `waitBudgetMs` in one alarm, due again `heartbeatMs` later
     * meanwhile, and after a failed job due again from `heartbeatMs`, doubling, up to `maxBackoffMs`. Each field left
     * out takes `WAKE_TIMING`'s: 10 minutes, 30 s and 10 minutes.
     */
    readonly wake?: Partial<WakeTiming>;
  };

/** The capability's id, which is also its jobs' owner. It is fixed, so a pending job keeps its owner across deploys. */
const CAPABILITY_ID = "motoko";
const WAKE_JOB = "motoko-wake";
const WAKE_FN = "wake";

/** What `images.cacheBytes` defaults to in a Durable Object: 16 MiB, an eighth of its isolate's 128 MB of memory. */
export const OBJECT_IMAGE_CACHE_BYTES = 16 * 1024 * 1024;
const WAKE_ERRORS_KEY = "motoko:wake-errors";

/**
 * Motoko's runtime in a Durable Object, as an Agents SDK capability. It runs one instance, whose scope is
 * `{ kind: agent.kind, name }` with the object's name, on a host made of the store and the object's alarm.
 *
 * The runtime arms the host with pi-durable's wake, and the capability keeps one Lifecycle job for it: due now while
 * work can run, due at the earliest sleep, and cancelled when nothing is due. When the job runs, it resumes the
 * instance. Resuming opens the instance if need be and carries on the work a lost isolate left. While work runs, the
 * job waits on it, at most `wake.waitBudgetMs` in one alarm, with the job due again one heartbeat later, so an evicted
 * object is restarted to carry the work on.
 */
export class MotokoCapability<Ports = unknown> extends LifecycleCapability {
  readonly #options: MotokoCapabilityOptions<Ports>;
  #host: MotokoHost | undefined;
  #runtime: PiRuntime | undefined;
  readonly #wakeLoop: WakeLoop;
  readonly #sockets: MotokoSockets | undefined;

  constructor(options: MotokoCapabilityOptions<Ports>) {
    super(CAPABILITY_ID);
    this.#options = options;
    this.#wakeLoop = new WakeLoop(
      {
        runtime: () => this.#runtime,
        instance: () => this.#instance(),
        schedule: (wake) => this.#schedule(wake),
        trackAlarmWork: (work) => this.lifecycle.trackAlarmWork(work),
      },
      wakeTimingOption(options.wake),
    );
    this.#sockets =
      options.connections &&
      new MotokoSockets(
        options.connections,
        () => this.#instance(),
        (error) =>
          this.lifecycle.events.emit("motoko:socket_error", {
            error: error instanceof Error ? error.message : String(error),
          }),
        { authorize: options.authorize, sessionOptions: options.sessionOptions, present: options.present },
      );
  }

  /** This object's scope, made of its agent's kind and the object's name. */
  get scope(): StorageScope {
    return { kind: this.#options.agent.kind, name: this.lifecycle.name };
  }

  /** The host the runtime runs on, which is the store with the object's alarm as its wake-up. */
  get host(): MotokoHost {
    if (this.#host !== undefined) return this.#host;
    const store = this.#options.store ?? durableObjectStore(this.lifecycle.storage, this.scope);
    const erase = store.erase?.bind(store);
    this.#host = {
      lease: (scope) => store.lease(scope),
      storage: (scope, lease) => store.storage(scope, lease),
      ...(erase !== undefined && { erase }),
      wake: { kind: "alarm", arm: (scope, wake) => this.#arm(scope, wake) },
    };
    return this.#host;
  }

  /** This object's instance, with its sessions, submissions and decisions. Waits until the object has started. */
  async instance(): Promise<PiInstance> {
    await this.lifecycle.ready();
    return this.#instance();
  }

  #instance(): PiInstance {
    if (this.#runtime === undefined) {
      const { agent, store: _store, images, wake: _wake, ...options } = this.#options;
      this.#runtime = createPiRuntime({
        ...options,
        ...(images !== undefined && {
          images: { ...images, cacheBytes: images.cacheBytes ?? OBJECT_IMAGE_CACHE_BYTES },
        }),
        agents: [agent],
        host: this.host,
      });
    }
    return this.#runtime.get(this.#options.agent, this.lifecycle.name);
  }

  /**
   * Runs when the object starts, also after a hibernation or an eviction. It reads on the sessions its open
   * connections followed from their last cursors. The read is not awaited, so startup does not wait for the instance
   * to open.
   */
  override onStart(): void {
    this.#sockets?.reattach();
  }

  /**
   * Claims the frames of Motoko's socket protocol. The Lifecycle offers a socket's message to every capability before
   * the `WebSockets` catch-all, so Motoko answers its own frames first and the rest reach the app's `onMessage`.
   */
  onWebSocketMessage(ws: WebSocket, message: WSMessage): boolean {
    return this.#sockets?.message(ws, message) ?? false;
  }

  /** Stops the closed connection's readers. The `WebSockets` capability owns the socket, so it handles the close. */
  onWebSocketClose(ws: WebSocket): boolean {
    this.#sockets?.closed(ws);
    return false;
  }

  onWebSocketError(ws: WebSocket): boolean {
    this.#sockets?.closed(ws);
    return false;
  }

  async onJob({ job }: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    if (job.id !== WAKE_JOB || job.fn !== WAKE_FN) return undefined;
    const outcome = await this.#wakeLoop.step();
    const { kv } = this.lifecycle.storage;
    if (kv.get(WAKE_ERRORS_KEY) !== undefined) kv.delete(WAKE_ERRORS_KEY);
    return outcome;
  }

  /**
   * Runs when the wake job failed through the Lifecycle's retries, as when the instance cannot open. The Lifecycle
   * would then complete the job, and nothing would wake the instance's work again. So the capability runs the job again
   * later, one heartbeat out at first, doubling the delay while the failures go on, up to `wake.maxBackoffMs`.
   */
  onJobError({ job }: LifecycleJobContext, error: unknown): LifecycleJobOutcome {
    if (job.id !== WAKE_JOB || job.fn !== WAKE_FN) return undefined;
    this.lifecycle.events.emit("motoko:wake_error", { error: error instanceof Error ? error.message : String(error) });
    const { kv } = this.lifecycle.storage;
    const errors = (kv.get<number>(WAKE_ERRORS_KEY) ?? 0) + 1;
    kv.put(WAKE_ERRORS_KEY, errors);
    const { heartbeatMs, maxBackoffMs } = this.#wakeLoop.timing;
    return { rescheduleAt: Date.now() + backoffMs({ firstMs: heartbeatMs, maxMs: maxBackoffMs }, errors - 1) };
  }

  /**
   * Closes the runtime, with its instance's Harness and lease and the wait on its work. Stored state and the wake job
   * stay. A later call, or the job, opens a new runtime.
   */
  async dispose(): Promise<void> {
    this.#sockets?.dispose();
    const runtime = this.#runtime;
    this.#runtime = undefined;
    this.#wakeLoop.endSleep();
    await runtime?.close();
  }

  async #arm(scope: StorageScope, wake: Wake): Promise<void> {
    const own = scopeKey(this.scope);
    if (scopeKey(scope) !== own) throw new TypeError(`This Durable Object wakes its own scope ${own} alone`);
    await this.#wakeLoop.arm(wake);
  }

  async #schedule(wake: Wake): Promise<void> {
    const { jobs } = this.lifecycle;
    const time = wake.active ? Date.now() : wake.at;
    if (time === undefined) {
      await jobs.cancel(WAKE_JOB);
      return;
    }
    await jobs.push({ id: WAKE_JOB, fn: WAKE_FN, time, singleflight: true, recoveryLoop: true });
  }
}
