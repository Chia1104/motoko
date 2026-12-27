import { getCurrentTools } from "@earendil-works/pi-ai";
import type { CredentialStore, Message } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createFauxCore, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type {
  FauxResponseFactory,
  FauxResponseStep,
  RegisterFauxProviderOptions,
} from "@earendil-works/pi-ai/providers/faux";
import { defineTool as definePiDurableTool, MemoryStorage } from "@earendil-works/pi-durable";
import type { ConversationId, JsonObject, Storage, StorageWrite, ToolRegistration } from "@earendil-works/pi-durable";
import { expect, onTestFinished, vi } from "vite-plus/test";
import * as z from "zod";

import { defineTool, modelCallId, scopeKey } from "@chia1104/motoko-core";
import type { MotokoSession, StorageScope, ToolContext } from "@chia1104/motoko-core";
import { decodeCursor, encodeCursor, foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, MotokoSessionView, StreamItem, ToolItem } from "@chia1104/motoko-wire";

import type { Instance } from "../src/engine/instance.ts";
import { createPiRuntime, inProcessLeases, processHost } from "../src/index.ts";
import type { MotokoHost, Lease, PiInstance, PiRuntime, PiRuntimeOptions } from "../src/index.ts";

/** The sessions, events and readers `instance` holds for its streams. */
export const heldStreams = (instance: PiInstance) => (instance as Instance).heldStreams();

/** A runtime that closes as the test that opened it ends. */
export function openRuntime<Ports>(options: PiRuntimeOptions<Ports>): PiRuntime {
  const runtime = createPiRuntime(options);
  onTestFinished(() => runtime.close());
  return runtime;
}

export const memoryHost = (): MotokoHost =>
  processHost({ lease: inProcessLeases(), storage: async () => new MemoryStorage() });

export interface MemoryPlace {
  readonly storages: Map<string, MemoryStorage>;
  readonly leases: (scope: StorageScope) => Promise<Lease>;
  readonly log: string[];
  readonly writers: Map<string, number>;
}

export function memoryPlace(): MemoryPlace {
  return { storages: new Map(), leases: inProcessLeases(), log: [], writers: new Map() };
}

export function durableMemoryHost(
  place: MemoryPlace = memoryPlace(),
  hooks: { releasing?: (scope: StorageScope) => Promise<void> } = {},
): MotokoHost {
  const label = (scope: StorageScope) => `${scope.kind}/${scope.name}`;
  return {
    wake: { kind: "process" },
    async lease(scope: StorageScope): Promise<Lease> {
      const lease = await place.leases(scope);
      place.log.push(`acquire ${label(scope)}`);
      let released = false;
      return {
        signal: lease.signal,
        async release() {
          if (released) return;
          released = true;
          await hooks.releasing?.(scope);
          await lease.release();
          place.log.push(`release ${label(scope)}`);
        },
      };
    },
    async storage(scope: StorageScope): Promise<Storage> {
      const key = scopeKey(scope);
      let memory = place.storages.get(key);
      if (!memory) {
        memory = new MemoryStorage();
        place.storages.set(key, memory);
      }
      const writers = (place.writers.get(key) ?? 0) + 1;
      place.writers.set(key, writers);
      if (writers > 1) throw new Error(`Two writers on ${label(scope)}`);
      const target = memory;
      // The Harness closes its storage. The data stays, as a database's data stays when a connection closes.
      return new Proxy(target, {
        get(object, property) {
          if (property === "close") {
            return async () => {
              place.writers.set(key, (place.writers.get(key) ?? 1) - 1);
            };
          }
          const value: unknown = Reflect.get(object, property, object);
          return typeof value === "function" ? value.bind(object) : value;
        },
      });
    },
  };
}

/** A host that counts the calls of each method of its storages. */
export function countingHost(): { host: MotokoHost; calls: Map<string, number> } {
  const base = durableMemoryHost();
  const calls = new Map<string, number>();
  const host: MotokoHost = {
    ...base,
    async storage(scope, lease) {
      return new Proxy(await base.storage(scope, lease), {
        get(object, property) {
          const value: unknown = Reflect.get(object, property, object);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            calls.set(String(property), (calls.get(String(property)) ?? 0) + 1);
            return Reflect.apply(value, object, args);
          };
        },
      });
    },
  };
  return { host, calls };
}

/** A host that keeps what it is asked to erase in `asked`, and fails to erase it while `failing.now`. */
export function erasingHost(place = memoryPlace(), failing: { now: boolean } = { now: false }) {
  const asked: ConversationId[][] = [];
  const host: MotokoHost = {
    ...durableMemoryHost(place),
    async erase(_scope: StorageScope, lease, conversations) {
      if (lease.signal.aborted) throw new Error("erase without the lease");
      asked.push([...conversations]);
      if (failing.now) throw new Error("disk full");
    },
  };
  return { host, asked };
}

/** A host that runs `before` ahead of each commit of its storage, which fails the commit by throwing. */
export function beforeCommits(
  place: MemoryPlace,
  before: (writes: readonly StorageWrite[]) => Promise<void>,
): MotokoHost {
  const base = durableMemoryHost(place);
  return {
    ...base,
    async storage(scope, lease) {
      const storage = await base.storage(scope, lease);
      return new Proxy(storage, {
        get(object, property) {
          if (property === "commit") {
            return async (...args: Parameters<typeof storage.commit>) => {
              await before(args[0].flat());
              return object.commit(...args);
            };
          }
          const value: unknown = Reflect.get(object, property, object);
          return typeof value === "function" ? value.bind(object) : value;
        },
      });
    },
  };
}

/** A host whose storage fails the first commit that `crashes` picks by its writes, as a process that dies in it does. */
export function crashingHost(place: MemoryPlace, crashes: (writes: readonly StorageWrite[]) => boolean): MotokoHost {
  let crashed = false;
  return beforeCommits(place, async (writes) => {
    if (crashed || !crashes(writes)) return;
    crashed = true;
    throw new Error("The process died");
  });
}

/** Picks the first commit after the one `first` picks. */
export const after = (first: (writes: readonly StorageWrite[]) => boolean) => {
  let seen = false;
  return (writes: readonly StorageWrite[]) => {
    if (seen) return true;
    seen = first(writes);
    return false;
  };
};

function credentialStore(key: () => string | undefined): CredentialStore {
  return {
    async read() {
      const value = key();
      return value === undefined ? undefined : { type: "api_key", key: value };
    },
    async list() {
      return key() === undefined ? [] : [{ providerId: "keyed", type: "api_key" }];
    },
    async modify() {
      throw new Error("read-only in tests");
    },
    async delete() {
      throw new Error("read-only in tests");
    },
  };
}

export function keyedModels(key: () => string | undefined) {
  const core = createFauxCore({ provider: "keyed", models: [{ id: "keyed-1" }] });
  const provider = createProvider({
    id: "keyed",
    auth: {
      apiKey: {
        name: "Keyed",
        resolve: async ({ credential }) =>
          credential?.key === undefined ? undefined : { auth: { apiKey: credential.key } },
      },
    },
    models: core.models,
    api: { stream: core.stream, streamSimple: core.streamSimple },
  });
  const models = createModels({ credentials: credentialStore(key) });
  models.setProvider(provider);
  return { faux: core, models };
}

export const keyedModel = { provider: "keyed", modelId: "keyed-1" };

export function fauxModels(options?: RegisterFauxProviderOptions) {
  const faux = fauxProvider(options);
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, model: { provider: faux.provider.id, modelId: faux.getModel().id } };
}

/** The ports of `remove`, which notes each key it deletes. */
export interface Ports {
  readonly deleted: string[];
}

export const remove = defineTool({
  name: "remove",
  description: "Delete a note",
  tier: "write",
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<Ports>) {
    ports.deleted.push(key);
    return { text: `deleted ${key}` };
  },
});

export const lookup = defineTool({
  name: "lookup",
  description: "Look up a note",
  tier: "read",
  parameters: z.object({ key: z.string() }),
  async execute({ key }) {
    return { text: `note ${key}` };
  },
});

/** The names of the tools a request offers the model, sorted. */
export const offered = (messages: readonly Message[]) =>
  getCurrentTools(messages)
    .map((tool) => tool.name)
    .sort();

export const fold = (items: readonly StreamItem[]) => foldEvents(items.map((item) => item.event));

/** The newest call of `view` that the model gave the id `given`. */
export const toolItem = (view: MotokoSessionView, given: string) =>
  view.items.findLast((item): item is ToolItem => item.kind === "tool" && modelCallId(item.toolCallId) === given);

/** The unique id of the newest call of `session` that the model gave the id `given`. */
export async function callId(session: MotokoSession, given: string): Promise<string> {
  const items: StreamItem[] = [];
  for await (const item of session.events({ live: false })) items.push(item);
  const item = toolItem(fold(items), given);
  if (item === undefined) throw new Error(`The session has no call ${given}`);
  return item.toolCallId;
}

export const isAsked = (event: MotokoEvent) => event.type === "approval:request";
export const asked = (items: readonly StreamItem[]) =>
  items.flatMap(({ event }) => (event.type === "approval:request" ? [event] : []));

export const call = (name: string, args: JsonObject, id: string) =>
  fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

/** Faux responses that keep the messages of each request they answer. */
export function recorded(steps: readonly FauxResponseStep[], requests: (readonly Message[])[] = []) {
  const respond = steps.map((step): FauxResponseFactory => (request, options, state, model) => {
    requests.push(request.messages);
    return typeof step === "function" ? step(request, options, state, model) : step;
  });
  return { requests, respond };
}

/** A faux response that waits for `release()`, or for its request to be stopped. */
export function held(text: string) {
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const step: FauxResponseFactory = async (_request, options) => {
    start();
    await new Promise<void>((resolve) => {
      void released.then(resolve);
      options?.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return fauxAssistantMessage(text);
  };
  return { step, started, release };
}

export const text = (value: string) => [{ type: "text" as const, text: value }];

/** A pi-durable tool that an app extension brings, answering `answer`. */
export const appTool = (name: string, answer: string, more: Partial<ToolRegistration> = {}): ToolRegistration =>
  definePiDurableTool({
    name,
    description: `The ${name} tool`,
    parameters: { type: "object", properties: { city: { type: "string" } } },
    async execute() {
      return { output: text(answer) };
    },
    ...more,
  });

export async function readUntil(
  session: MotokoSession,
  until: (event: MotokoEvent, items: readonly StreamItem[]) => boolean,
  options: { from?: string; timeoutMs?: number } = {},
): Promise<StreamItem[]> {
  const items: StreamItem[] = [];
  const signal = AbortSignal.timeout(options.timeoutMs ?? 5_000);
  for await (const item of session.events({ ...(options.from !== undefined && { from: options.from }), signal })) {
    items.push(item);
    if (until(item.event, items)) return items;
  }
  throw new Error(`Stream ended before the expected event; read: ${items.map((item) => item.event.type).join(", ")}`);
}

export async function nextUntil(
  reader: AsyncIterator<StreamItem>,
  stop: (result: IteratorResult<StreamItem>) => boolean,
): Promise<void> {
  let result = await reader.next();
  while (!stop(result)) result = await reader.next();
}

export const settledTypes = (items: readonly StreamItem[]) =>
  items
    .map((item) => item.event.type)
    .filter(
      (type) =>
        type !== "assistant:start" &&
        type !== "assistant:delta" &&
        type !== "tool:draft" &&
        type !== "tool:update" &&
        type !== "queue",
    );

export const isRunEnd = (event: MotokoEvent) => event.type === "run:end";

export function follow(session: MotokoSession, from?: string) {
  const controller = new AbortController();
  const items: StreamItem[] = [];
  const listeners = new Set<() => void>();
  const done = (async () => {
    for await (const item of session.events({ ...(from !== undefined && { from }), signal: controller.signal })) {
      items.push(item);
      for (const listener of listeners) listener();
    }
  })();
  return {
    items,
    async until(until: (items: readonly StreamItem[]) => boolean, timeoutMs = 5_000): Promise<StreamItem[]> {
      if (until(items)) return items;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`Timed out; read: ${items.map((item) => item.event.type).join(", ")}`));
        }, timeoutMs);
        const check = () => {
          if (!until(items)) return;
          clearTimeout(timer);
          listeners.delete(check);
          resolve();
        };
        listeners.add(check);
      });
      return items;
    },
    async stop(): Promise<void> {
      controller.abort();
      await done;
    },
  };
}

export const eventually = (condition: () => boolean, timeout = 5_000) =>
  vi.waitUntil(condition, { timeout, interval: 5 });

export const runEnds = (items: readonly StreamItem[]) => items.filter((item) => isRunEnd(item.event)).length;

export function committedOnly(cursor: string): string {
  const position = decodeCursor(cursor);
  if (!position) throw new Error(`Not a cursor: ${cursor}`);
  const { log: _log, ...rest } = position;
  return encodeCursor(rest);
}

export async function expectEveryResumeFolds(session: MotokoSession, live: readonly StreamItem[]): Promise<void> {
  const view = fold(live);
  const last = live.at(-1)!.cursor;
  for (const [index, { cursor, event }] of live.slice(0, -1).entries()) {
    for (const from of [cursor, committedOnly(cursor)]) {
      const back = await readUntil(session, (_event, items) => items.at(-1)!.cursor === last, { from });
      expect(fold([...live.slice(0, index + 1), ...back]), `resumed after ${event.type} at ${from}`).toEqual(view);
    }
  }
}
