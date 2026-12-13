import { agentsOf, assertRunnable, LeaseHeldError, MAX_TIMEOUT_MS, scopeKey } from "@chia1104/motoko-core";
import type { AgentDefinition, MotokoRuntime, StorageScope } from "@chia1104/motoko-core";

import { COURIER_TIMING } from "./engine/asks.ts";
import type { CourierTiming } from "./engine/asks.ts";
import { piImages } from "./engine/images.ts";
import { Instance } from "./engine/instance.ts";
import type { PiInstance, RuntimeCore } from "./engine/instance.ts";
import type { Clock, InstanceInspection } from "./engine/lifecycle.ts";
import { nestedApprovalTimeoutOf } from "./options.ts";
import type { PiRuntimeOptions } from "./options.ts";
import { serialPulls } from "./serial-pulls.ts";

export interface PiRuntimeInspection {
  /** Instances that hold, or are acquiring or releasing, their scope's lease. */
  readonly open: number;
  /** Every instance the runtime holds: the open ones, and those closed for idleness that it reopens for a due sleep. */
  readonly instances: readonly InstanceInspection[];
}

export interface RecoverOptions {
  /** How many instances open at a time. It defaults to 4. */
  readonly concurrency?: number;
}

/** What `recover()` did with each scope the host listed. */
export interface RecoverResult {
  /** Opened, so they carry on what they left: a run, a call, a due sleep. */
  readonly opened: readonly StorageScope[];
  /** Another writer holds them and carries on their work. A crashed writer's lease frees them once it expires. */
  readonly held: readonly StorageScope[];
  /** Of an agent kind this runtime does not have. */
  readonly unknown: readonly StorageScope[];
  readonly failed: readonly { readonly scope: StorageScope; readonly error: unknown }[];
}

export interface PiRuntime extends MotokoRuntime {
  /**
   * The instance `name` of `agent`, opened lazily. A runtime has one per scope. While the app holds a handle, `get`
   * returns that same handle, also after an idle close.
   */
  get(agent: AgentDefinition | string, name: string): PiInstance;
  /**
   * Opens every instance the host's `unfinished()` lists, so the run, call or sleep that a crashed or closed process
   * left carries on without waiting for a call. With `closeIdleAfterMs`, those with nothing to do close again once
   * idle. Run it at startup, and again from time to time where several processes share a storage, to take over the
   * scopes of one that crashed once their leases expire. Throws a `TypeError` for a host without `unfinished`.
   */
  recover(options?: RecoverOptions): Promise<RecoverResult>;
  /** What the runtime holds now. */
  inspect(): PiRuntimeInspection;
}

const systemClock: Clock = {
  now: () => Date.now(),
  timer(callback, ms, keepAlive) {
    // A deadline later than a timer's longest delay is reached in steps.
    const handle = setTimeout(callback, Math.min(Math.max(ms, 0), MAX_TIMEOUT_MS));
    // SAFETY: Node.js timers have `unref`; other runtimes have nothing to unreference.
    if (!keepAlive) (handle as { unref?: () => void }).unref?.();
    return () => clearTimeout(handle);
  },
};

/**
 * The runtime, which binds agent definitions to a host, model access and the app's ports. Each named instance of an
 * agent is one pi-durable Harness over the storage the host opens for its scope. The instance opens at first use and
 * is held under the host's single-writer lease until it closes. It closes on `close()`, a lost lease, a failed
 * storage, or once idle with `closeIdleAfterMs`, and its next call opens it again.
 */
export function createPiRuntime<Ports>(options: PiRuntimeOptions<Ports>): PiRuntime {
  const agents = new Map<string, AgentDefinition>();
  for (const agent of options.agents) {
    if (agents.has(agent.kind)) throw new TypeError(`Two agents of kind \`${agent.kind}\``);
    agents.set(agent.kind, agent);
  }
  // Also throws unless every agent, sub-agents included, is one definition per kind.
  assertRunnable(agentsOf(options.agents).values(), "pi", "pi");
  if ((options.models === undefined) === (options.modelsFor === undefined)) {
    throw new TypeError("Pass exactly one of `models` and `modelsFor`");
  }
  if (("ports" in options && options.ports !== undefined) === (options.portsFor !== undefined)) {
    throw new TypeError("Pass exactly one of `ports` and `portsFor`");
  }
  const idle = options.closeIdleAfterMs;
  if (idle !== undefined && !(Number.isFinite(idle) && idle > 0)) {
    throw new TypeError("`closeIdleAfterMs` must be a positive number of milliseconds");
  }
  const nested = nestedApprovalTimeoutOf(options);
  if (!(Number.isFinite(nested) && nested > 0)) {
    throw new TypeError("`nestedApprovalTimeoutMs` must be a positive number of milliseconds");
  }
  let closed = false;
  const instances = new Map<string, WeakRef<Instance>>();
  const collected = new FinalizationRegistry<string>((key) => {
    if (instances.get(key)?.deref() === undefined) instances.delete(key);
  });
  const held = new Set<Instance>();
  const core: RuntimeCore = {
    options: options as PiRuntimeOptions<unknown>,
    clock: systemClock,
    courier: COURIER_TIMING,
    images: options.images === undefined ? undefined : piImages(options.images),
    hold: (instance) => void held.add(instance),
    letGo: (instance) => void held.delete(instance),
  };

  const runtime: PiRuntime = {
    get(agent, name) {
      if (closed) throw new TypeError("The runtime is closed");
      const kind = typeof agent === "string" ? agent : agent.kind;
      const definition = agents.get(kind);
      if (!definition || (typeof agent !== "string" && agent !== definition)) {
        throw new TypeError(`Agent \`${kind}\` is not one of this runtime's agents`);
      }
      const key = scopeKey({ kind, name });
      let instance = instances.get(key)?.deref();
      if (!instance || instance.closed) {
        instance = new Instance(definition, name, core);
        instances.set(key, new WeakRef(instance));
        collected.register(instance, key);
      }
      return instance;
    },
    async recover(recoverOptions) {
      const { host } = options;
      if (host.unfinished === undefined) throw new TypeError("The host cannot list scopes with unfinished work");
      const concurrency = recoverOptions?.concurrency ?? 4;
      if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
        throw new TypeError("`concurrency` must be a positive integer");
      }
      const result = { opened: [] as StorageScope[], held: [] as StorageScope[], unknown: [] as StorageScope[] };
      const failed: { scope: StorageScope; error: unknown }[] = [];
      const scopes = serialPulls(host.unfinished()[Symbol.asyncIterator]());
      const work = async () => {
        for (;;) {
          const next = await scopes.next();
          if (next.done === true || closed) return;
          const scope = next.value;
          if (!agents.has(scope.kind)) {
            result.unknown.push(scope);
            continue;
          }
          try {
            await runtime.get(scope.kind, scope.name).open();
            result.opened.push(scope);
          } catch (error) {
            if (error instanceof LeaseHeldError) result.held.push(scope);
            else failed.push({ scope, error });
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, work));
      return { ...result, failed };
    },
    inspect() {
      const all = [...held].map((instance) => instance.inspection());
      const open = all.filter(({ state }) => state === "opening" || state === "open" || state === "closing").length;
      return { open, instances: all };
    },
    async close() {
      closed = true;
      const all = new Set(held);
      for (const ref of instances.values()) {
        const instance = ref.deref();
        if (instance) all.add(instance);
      }
      await Promise.all([...all].map((instance) => instance.close()));
      instances.clear();
      held.clear();
    },
  };
  cores.set(runtime, core);
  return runtime;
}

const cores = new WeakMap<MotokoRuntime, RuntimeCore>();

export function setCourierTimingForTests(runtime: PiRuntime, timing: Partial<CourierTiming>): void {
  const core = cores.get(runtime);
  if (core === undefined) throw new TypeError("Not a runtime made by createPiRuntime");
  core.courier = { ...core.courier, ...timing };
}

export function heldStreams(instance: PiInstance): ReturnType<Instance["heldStreams"]> {
  if (!(instance instanceof Instance)) throw new TypeError("Not an instance made by createPiRuntime");
  return instance.heldStreams();
}
