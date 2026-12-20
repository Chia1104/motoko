import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Storage } from "@earendil-works/pi-durable";
import { commitWrites, createExpectAssertions } from "@earendil-works/pi-durable/testing";
import type { StorageConformanceRunner } from "@earendil-works/pi-durable/testing";

import { defineAgent, LeaseHeldError, scopeKey } from "@chia1104/motoko-core";
import type { StorageScope } from "@chia1104/motoko-core";
import type { RecoveringRuntime, RuntimeConformanceSetup } from "@chia1104/motoko-core/testing";

import type { Lease, MotokoHost } from "./host.ts";
import type { InstanceReport } from "./options.ts";
import { createPiRuntime } from "./runtime.ts";

/** Calls `use` once with a host, then cleans up whatever the host holds, such as a directory or a database. */
export type HostConformanceProvider = (use: (host: MotokoHost) => Promise<void>) => Promise<void>;

/**
 * Calls `use` once with a fresh host that serves one scope alone and with that scope, then cleans up. The scope is one
 * no earlier case used, as a fresh Durable Object's is.
 */
export type SingleScopeHostConformanceProvider = (
  use: (host: MotokoHost, scope: StorageScope) => Promise<void>,
) => Promise<void>;

const context = BACKGROUND_CONTEXT;

const freshScope = (): StorageScope => ({ kind: "conformance", name: crypto.randomUUID() });

async function failureOf(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function listed(host: MotokoHost): Promise<StorageScope[]> {
  const scopes: StorageScope[] = [];
  for await (const scope of host.unfinished!()) scopes.push(scope);
  return scopes;
}

const sameScope = (a: StorageScope) => (b: StorageScope) => a.kind === b.kind && a.name === b.name;

type HostCase = (host: MotokoHost, fresh: () => StorageScope) => Promise<void>;

function hostCases(runner: StorageConformanceRunner, single: boolean): Record<string, HostCase> {
  const assert = createExpectAssertions(runner.expect);
  const assertHeld = (error: unknown) =>
    assert.ok(error instanceof LeaseHeldError, `Expected a LeaseHeldError, got ${String(error)}`);

  return {
    async "refuses a second lease on a held scope with LeaseHeldError, and the holder keeps it"(host, fresh) {
      const scope = fresh();
      const holder = await host.lease(scope);
      assertHeld(await failureOf(() => host.lease(scope)));
      assert.strictEqual(holder.signal.aborted, false);
      await holder.release();
    },

    async "frees the scope on release, so the next lease succeeds"(host, fresh) {
      const scope = fresh();
      const first = await host.lease(scope);
      await first.release();
      const second = await host.lease(scope);
      assert.strictEqual(second.signal.aborted, false);
      await second.release();
    },

    async "releases once: a stale second release does not free the scope's next holder"(host, fresh) {
      const scope = fresh();
      const stale = await host.lease(scope);
      await stale.release();
      const holder = await host.lease(scope);
      await stale.release();
      assertHeld(await failureOf(() => host.lease(scope)));
      assert.strictEqual(holder.signal.aborted, false);
      await holder.release();
    },

    ...(single
      ? {
          async "refuses every scope but its own with a TypeError, also one a `/` away"(host, fresh) {
            const scope = fresh();
            for (const other of [
              { kind: scope.kind, name: `${scope.name}/x` },
              { kind: `${scope.kind}/x`, name: scope.name },
            ]) {
              const error = await failureOf(() => host.lease(other));
              assert.ok(
                error instanceof TypeError,
                `Expected a TypeError for ${JSON.stringify(other)}, got ${String(error)}`,
              );
            }
            const lease = await host.lease(scope);
            assert.strictEqual(lease.signal.aborted, false);
            await lease.release();
          },
        }
      : {
          async "keeps apart two scopes that differ only in where a `/` falls"(host) {
            const id = crypto.randomUUID();
            const left = { kind: `${id}/x`, name: "y" };
            const right = { kind: id, name: "x/y" };
            const leftLease = await host.lease(left);
            const rightLease = await host.lease(right);
            const leftStorage = await host.storage(left, leftLease);
            try {
              await commitWrites(leftStorage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
            } finally {
              await leftStorage.close(context);
            }
            const rightStorage = await host.storage(right, rightLease);
            try {
              assert.strictEqual(await rightStorage.conversation(ROOT_CONVERSATION_ID, context), undefined);
            } finally {
              await rightStorage.close(context);
            }
            await leftLease.release();
            await rightLease.release();
          },
        }),

    async "rejects an invalid scope with a TypeError"(host) {
      for (const scope of [
        { kind: "", name: "x" },
        { kind: "conformance", name: "a\0b" },
      ]) {
        const error = await failureOf(() => host.lease(scope));
        assert.ok(
          error instanceof TypeError,
          `Expected a TypeError for ${JSON.stringify(scope)}, got ${String(error)}`,
        );
      }
    },

    async "opens a usable storage under a held lease, whose signal stays unaborted"(host, fresh) {
      const scope = fresh();
      const lease = await host.lease(scope);
      const storage = await host.storage(scope, lease);
      try {
        await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
        assert.partialDeepEqual(await storage.conversation(ROOT_CONVERSATION_ID, context), {
          id: ROOT_CONVERSATION_ID,
        });
        assert.strictEqual(lease.signal.aborted, false);
      } finally {
        await storage.close(context);
      }
      await lease.release();
    },

    async "takes what an instance left at release, and frees the scope"(host, fresh) {
      const scope = fresh();
      const lease = await host.lease(scope);
      await lease.release({ active: true, at: Date.now() + 60_000 });
      const next = await host.lease(scope);
      assert.strictEqual(next.signal.aborted, false);
      await next.release({ active: false });
    },

    async "lists, with `unfinished`, a scope whose last open left work that can run, or a sleep"(host, fresh) {
      if (host.unfinished === undefined) return;
      const running = fresh();
      const sleeping = fresh();
      for (const [scope, wake] of [
        [running, { active: true }],
        [sleeping, { active: false, at: Date.now() + 60_000 }],
      ] as const) {
        const lease = await host.lease(scope);
        const storage = await host.storage(scope, lease);
        try {
          await commitWrites(storage, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
        } finally {
          await storage.close(context);
        }
        await lease.release(wake);
      }
      const scopes = await listed(host);
      assert.ok(scopes.some(sameScope(running)), "Expected the scope left with work that can run");
      assert.ok(scopes.some(sameScope(sleeping)), "Expected the scope left with a sleep");
    },

    async "erases, with `erase`, a deleted session and what it owns while the instance stays open, and keeps the others"(
      host,
      fresh,
    ) {
      const erase = host.erase?.bind(host);
      if (erase === undefined) return;
      const reports: InstanceReport[] = [];
      const asked: string[][] = [];
      const { kind, name } = fresh();
      const agent = defineAgent({ kind, instructions: "You answer.", tools: [] });
      const runtime = createPiRuntime({
        agents: [agent],
        host: {
          wake: host.wake,
          lease: (scope) => host.lease(scope),
          storage: (scope, lease) => host.storage(scope, lease),
          async erase(scope, lease, conversations) {
            asked.push(conversations.map(String));
            await erase(scope, lease, conversations);
          },
        },
        models: createModels(),
        ports: {},
        defaultModel: { provider: "conformance", modelId: "none" },
        onReport: (report) => reports.push(report),
      });
      let keptIds: string[] = [];
      try {
        const instance = runtime.get(agent, name);
        const kept = await instance.createSession();
        const doomed = await instance.createSession();
        await instance.session(doomed.id).delete();
        // The host is asked before `delete` resolves.
        assert.deepEqual(asked, [[doomed.id]]);
        const later = await instance.createSession();
        assert.ok(Number(later.id) > Number(doomed.id), "Expected a session made after the erase to take a new ID");
        keptIds = [kept.id, later.id].sort();
        assert.deepEqual((await instance.listSessions()).map(({ id }) => id).sort(), keptIds);
        await instance.close();
        assert.deepEqual(reports, []);
        assert.deepEqual((await runtime.get(agent, name).listSessions()).map(({ id }) => id).sort(), keptIds);
        await runtime.get(agent, name).close();
      } finally {
        await runtime.close();
      }
      const scope = { kind, name };
      const lease = await host.lease(scope);
      const storage = await host.storage(scope, lease);
      try {
        const ids = (await storage.scanConversations({}, 10, undefined, context)).items.map((record) =>
          String(record.id),
        );
        assert.deepEqual(ids.sort(), keptIds);
      } finally {
        await storage.close(context);
        await lease.release();
      }
    },
  };
}

/**
 * Registers the cases of the host contract under `name`. The contract is `MotokoHost` and `Lease` in `host.ts`. The
 * cases cover the single-writer lease, its release, scope validation, storage opened under a held lease, and
 * `unfinished()` and `erase()` for a host that has them. They test only what every host must do. An adapter's own
 * guarantees, such as expiry, other processes and fencing, stay in its own tests. Each case runs on scopes of its own,
 * so one host may serve every case.
 */
export function registerHostConformance(
  runner: StorageConformanceRunner,
  name: string,
  withHost: HostConformanceProvider,
): void {
  const cases = hostCases(runner, false);
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(cases)) runner.it(title, () => withHost((host) => run(host, freshScope)));
  });
}

/**
 * Registers the same cases for a host that serves one scope alone, as a Durable Object's host serves the object's own.
 * Every case runs on a fresh host and its scope. The host must refuse every other scope with a `TypeError` in place of
 * keeping two scopes apart.
 */
export function registerSingleScopeHostConformance(
  runner: StorageConformanceRunner,
  name: string,
  withHost: SingleScopeHostConformanceProvider,
): void {
  const cases = hostCases(runner, true);
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(cases)) {
      runner.it(title, () => withHost((host, scope) => run(host, () => scope)));
    }
  });
}

const crashed = () => new Error("The process crashed");

/**
 * Makes pi runtimes for core's `registerRecoveryConformance`, each as one process of an app, on a host `open` makes for
 * it. `crash` kills the process: each storage it opened closes and refuses every call from then on, so nothing it still
 * runs reaches the data, and `expire` ends each lease it held, as a lease whose time runs out ends, so that another
 * process may take the scope at once. `recover` is `runtime.recover()`, which must open every scope whose lease the
 * process held when it crashed, each of which a case crashes in the middle of its work, find none of an agent it does
 * not have, and leave none held or failed. So a host whose `unfinished` leaves out a scope fails, even where a later
 * call would open the scope and carry its work on.
 */
export function crashablePi(
  open: () => MotokoHost,
  expire: (scope: StorageScope, lease: Lease) => Promise<void>,
): (setup: RuntimeConformanceSetup) => RecoveringRuntime {
  // The scopes whose leases the last process to crash held, which the next to recover must open.
  let cutOff: StorageScope[] = [];
  return (setup) => {
    const base = open();
    let alive = true;
    const leases: { scope: StorageScope; lease: Lease; lost: AbortController; released: boolean }[] = [];
    // The store's own lease for each lease the process holds, which a store that fences its commits needs.
    const own = new WeakMap<Lease, Lease>();
    const connections = new Set<Storage>();
    const host: MotokoHost = {
      wake: base.wake,
      async lease(scope) {
        if (!alive) throw crashed();
        const lease = await base.lease(scope);
        const lost = new AbortController();
        const kept = { scope, lease, lost, released: false };
        leases.push(kept);
        const held: Lease = {
          signal: AbortSignal.any([lease.signal, lost.signal]),
          release: async (wake) => {
            if (!alive) return;
            kept.released = true;
            await lease.release(wake);
          },
        };
        own.set(held, lease);
        return held;
      },
      async storage(scope, lease) {
        if (!alive) throw crashed();
        const storage = await base.storage(scope, own.get(lease) ?? lease);
        connections.add(storage);
        return new Proxy(storage, {
          get(object, property) {
            const value: unknown = Reflect.get(object, property, object);
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => {
              if (!alive) throw crashed();
              if (property === "close") connections.delete(storage);
              return Reflect.apply(value, object, args);
            };
          },
        });
      },
      ...(base.unfinished !== undefined && { unfinished: () => base.unfinished!() }),
      ...(base.erase !== undefined && {
        erase: (scope, lease, conversations) => {
          if (!alive) throw crashed();
          return base.erase!(scope, own.get(lease) ?? lease, conversations);
        },
      }),
    };
    const runtime = createPiRuntime({ ...setup, host, ports: {} });
    return {
      runtime,
      async crash() {
        alive = false;
        const cut = new Map(leases.filter(({ released }) => !released).map(({ scope }) => [scopeKey(scope), scope]));
        cutOff = [...cut.values()];
        // A dead process's connections close with it, and its leases run out.
        for (const storage of connections) await storage.close(context);
        connections.clear();
        for (const { scope, lease, lost } of leases) {
          lost.abort(crashed());
          await expire(scope, lease);
        }
      },
      async recover() {
        const { opened, held, unknown, failed } = await runtime.recover();
        const found = new Set(opened.map(scopeKey));
        const missed = cutOff.filter((scope) => !found.has(scopeKey(scope)));
        cutOff = [];
        if (missed.length > 0 || held.length > 0 || unknown.length > 0 || failed.length > 0) {
          throw new Error(`recover() left ${JSON.stringify({ missed, held, unknown, failed })}`);
        }
      },
    };
  };
}
