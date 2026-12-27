import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { vi } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDeferredTool, defineTool, modelCallId } from "@chia1104/motoko-core";
import type { AgentDefinition, DeferredContext, PortsResolver } from "@chia1104/motoko-core";
import type { MotokoEvent, ReplyAddress } from "@chia1104/motoko-wire";

import { COMPACTION_POLICY, createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type {
  AdvanceResult,
  DurableReport,
  DurableRuntime,
  DurableRuntimeOptions,
  LiveChannel,
  LiveNotice,
  LoggedEntry,
  SessionDoc,
  SessionRef,
  SessionStore,
} from "../src/index.ts";

const LONG_MESSAGE_TOKENS = COMPACTION_POLICY.keepRecentTokens + 3_000;
const CHARS_PER_TOKEN = 3.5;
const FILLER = "apples and pears ";

export const long = (marker: string) =>
  `${marker} ${FILLER.repeat(Math.ceil((LONG_MESSAGE_TOKENS * CHARS_PER_TOKEN) / FILLER.length))}`;
export const noted = fauxAssistantMessage("Noted.");
export const OVERFLOW = "prompt is too long: 213462 tokens > 200000 maximum";
export const overflowed = fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERFLOW });

/** What a test sets of its `fauxRuntime`, and the context window of its model. */
export type FauxOptions = Partial<
  Omit<DurableRuntimeOptions<object>, "agents" | "models" | "modelsFor" | "ports" | "portsFor">
> & { contextWindow?: number };

/** A runtime of `agent` whose model is pi-ai's faux provider, answering with `replies`. */
export function fauxRuntime(
  agent: AgentDefinition,
  replies: readonly FauxResponseStep[],
  { contextWindow = 128_000, ...options }: FauxOptions = {},
) {
  const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow }] });
  faux.setResponses([...replies]);
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = createDurableRuntime({
    agents: [agent],
    store: memorySessionStore(),
    models,
    defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
    ports: {},
    ...options,
  });
  return { runtime, faux };
}

export type Session = ReturnType<ReturnType<DurableRuntime["get"]>["session"]>;

export async function withNotes(
  replies: readonly FauxResponseStep[],
  options: FauxOptions,
  body: (notes: { session: Session; requests: string[] }) => Promise<void>,
): Promise<void> {
  const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
  const requests: string[] = [];
  const recorded = replies.map((reply): FauxResponseStep => (context, options, state, model) => {
    requests.push(JSON.stringify(context.messages));
    return typeof reply === "function" ? reply(context, options, state, model) : reply;
  });
  const { runtime } = fauxRuntime(agent, recorded, options);
  try {
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await body({ session: instance.session(id), requests });
  } finally {
    await runtime.close();
  }
}

export function read(session: Session, until: (events: readonly MotokoEvent[]) => boolean) {
  const events: MotokoEvent[] = [];
  const done = (async () => {
    for await (const { event } of session.events()) {
      events.push(event);
      if (until(events)) return;
    }
  })();
  return { events, done };
}

export const runEnds = (count: number) => (events: readonly MotokoEvent[]) =>
  events.filter((event) => event.type === "run:end").length >= count;

/** How each call ended, by the model's id of it. */
export const endsOf = (events: readonly MotokoEvent[]) =>
  events.flatMap((event) => (event.type === "tool:end" ? [[modelCallId(event.toolCallId), event.status]] : []));

export const compactionOf = (events: readonly MotokoEvent[]) =>
  events.filter((event) => event.type.startsWith("compaction:") || event.type === "session:compacted");

/** A reply that waits until its request is stopped, calling `stopped` then. */
export function hangingUntilAborted(stopped: () => void = () => undefined) {
  const { promise: requested, resolve: request } = Promise.withResolvers<void>();
  const reply: FauxResponseStep = (_context, options) =>
    new Promise((resolve) => {
      request();
      const stop = () => {
        stopped();
        resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "aborted" }));
      };
      if (options?.signal?.aborted === true) stop();
      else options?.signal?.addEventListener("abort", stop, { once: true });
    });
  return { reply, requested };
}

/** `store`, and what each `entries` call on it returned. */
export function recordingEntries(store: SessionStore) {
  const reads: LoggedEntry[][] = [];
  const recorded: SessionStore = {
    ...store,
    entries: async (scope, id, after) => {
      const entries = await store.entries(scope, id, after);
      reads.push(entries);
      return entries;
    },
  };
  return { recorded, reads };
}

/** `store`, whose first commit of an entry of `type` goes through `hook`, which may make that commit with `commit`. */
export function onFirst(
  store: SessionStore,
  type: LoggedEntry["entry"]["type"],
  hook: (commit: () => Promise<boolean>) => Promise<boolean>,
): SessionStore {
  let hooked = false;
  return {
    ...store,
    commit: async (scope, id, change) => {
      if (hooked || !change.entries.some(({ entry }) => entry.type === type)) return store.commit(scope, id, change);
      hooked = true;
      return hook(() => store.commit(scope, id, change));
    },
  };
}

type Started = Pick<DeferredContext, "requestId" | "replyTo">;

export async function withAsker(
  { cancel, ...options }: FauxOptions & { cancel?: () => Promise<void> },
  body: (asker: {
    session: Session;
    started: Started[];
    events: (until: (events: readonly MotokoEvent[]) => boolean) => Promise<readonly MotokoEvent[]>;
  }) => Promise<void>,
): Promise<void> {
  const started: Started[] = [];
  const ask = defineDeferredTool({
    name: "ask",
    description: "Ask someone; the answer comes later",
    tier: "read",
    parameters: z.object({ question: z.string() }),
    async start(_args, { requestId, replyTo }) {
      started.push({ requestId, replyTo });
    },
    ...(cancel !== undefined && { cancel }),
  });
  const agent = defineAgent({ kind: "asker", instructions: "You ask others.", tools: [ask] });
  const replies = [
    fauxAssistantMessage(fauxToolCall("ask", { question: "Why?" }, { id: "q-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Bob says: because."),
  ];
  const { runtime } = fauxRuntime(agent, replies, options);
  try {
    const instance = runtime.get(agent, "a");
    const session = instance.session((await instance.createSession()).id);
    const events = async (until: (events: readonly MotokoEvent[]) => boolean) => {
      const reading = read(session, until);
      await reading.done;
      return reading.events;
    };
    await body({ session, started, events });
  } finally {
    await runtime.close();
  }
}

const remove = defineTool({
  name: "remove",
  description: "Delete a note",
  tier: "write",
  parameters: z.object({ key: z.string() }),
  execute: async ({ key }) => ({ text: `deleted ${key}` }),
});

export async function withLimit(
  maxRunMs: number,
  replies: FauxResponseStep[],
  { portsFor, ignoresAbort = false }: { portsFor?: PortsResolver<object>; ignoresAbort?: boolean },
  body: (limited: {
    session: Session;
    requests: () => number;
    ran: string[];
    reports: DurableReport[];
  }) => Promise<void>,
): Promise<void> {
  const ran: string[] = [];
  const stubborn = defineTool({
    name: "stubborn",
    description: "Take 150 ms, stopped or not",
    tier: "read",
    parameters: z.object({}),
    execute: async (_args, { toolCallId }) => {
      ran.push(toolCallId);
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { text: "done" };
    },
  });
  const slow = defineTool({
    name: "slow",
    description: "Take 150 ms",
    tier: "read",
    parameters: z.object({}),
    execute: (_args, { signal }) =>
      new Promise<{ text: string }>((resolve, reject) => {
        const timer = setTimeout(() => resolve({ text: "done" }), 150);
        signal.addEventListener("abort", () => (clearTimeout(timer), reject(new Error("stopped"))), { once: true });
      }),
  });
  const agent = defineAgent({
    kind: "limited",
    instructions: "You work.",
    tools: [slow, stubborn, remove],
    policy: { requiresApproval: ["write"] },
  });
  const faux = fauxProvider();
  faux.setResponses(replies);
  const models = createModels();
  models.setProvider(faux.provider);
  const runtimeModels: typeof models = ignoresAbort
    ? Object.assign(Object.create(models) as typeof models, {
        streamSimple: (...[model, context, options]: Parameters<typeof models.streamSimple>) => {
          const { signal: _signal, ...withoutSignal } = options ?? {};
          return models.streamSimple(model, context, withoutSignal);
        },
      })
    : models;
  const reports: DurableReport[] = [];
  const runtime = createDurableRuntime({
    agents: [agent],
    store: memorySessionStore(),
    models: runtimeModels,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    ...(portsFor === undefined ? { ports: {} } : { portsFor }),
    maxRunMs: ({ agent: kind }) => (kind === "limited" ? maxRunMs : undefined),
    onReport: (report) => reports.push(report),
  });
  try {
    const instance = runtime.get(agent, "a");
    const session = instance.session((await instance.createSession()).id);
    await body({ session, requests: () => faux.state.callCount, ran, reports });
  } finally {
    await runtime.close();
  }
}

export const ALICE: ReplyAddress = {
  scope: { kind: "asker", name: "alice" },
  sessionId: "s-a",
  toolCallId: "q-1",
  token: "t",
};

export const pollUntil = (check: () => boolean | Promise<boolean>) =>
  vi.waitUntil(check, { timeout: 5_000, interval: 5 });

export async function withAsked(
  {
    replies = [fauxAssistantMessage("Because.")],
    store = memorySessionStore(),
    ...options
  }: Omit<FauxOptions, "onReport"> & { replies?: readonly FauxResponseStep[] },
  body: (asked: {
    session: Session;
    reports: DurableReport[];
    pending: () => Promise<SessionDoc["replies"]>;
  }) => Promise<void>,
): Promise<void> {
  const agent = defineAgent({
    kind: "answers",
    instructions: "You answer.",
    tools: [remove],
    policy: { requiresApproval: ["write"] },
  });
  const reports: DurableReport[] = [];
  const onReport = (report: DurableReport) => reports.push(report);
  const { runtime } = fauxRuntime(agent, replies, { ...options, store, onReport });
  try {
    const instance = runtime.get(agent, "bob");
    const session = instance.session((await instance.createSession()).id);
    const pending = async () => (await store.read(instance.scope, session.id))?.doc.replies;
    await body({ session, reports, pending });
  } finally {
    await runtime.close();
  }
}

/**
 * A runtime the test drives itself, calling `advance` as two workers might, on a live channel that holds every notice
 * published on it until `deliver()`, so a work's watch reads the session again only once the test lets it.
 */
export function drivenRuntime(
  agent: AgentDefinition,
  replies: readonly FauxResponseStep[],
  { store = memorySessionStore(), ...options }: FauxOptions = {},
): { runtime: DurableRuntime; store: SessionStore; deliver: () => void } {
  const listeners = new Map<string, Set<(notice: LiveNotice) => void>>();
  const held: (readonly [string, LiveNotice])[] = [];
  const live: LiveChannel = {
    publish: (topic, notice) => void held.push([topic, notice]),
    subscribe: (topic, listener) => {
      const subscribed = listeners.get(topic) ?? new Set();
      subscribed.add(listener);
      listeners.set(topic, subscribed);
      return () => void subscribed.delete(listener);
    },
  };
  const { runtime } = fauxRuntime(agent, replies, {
    store,
    live,
    waitRecheckMs: 10,
    start: () => undefined,
    ...options,
  });
  const deliver = () => {
    for (const [topic, notice] of held.splice(0)) for (const listener of listeners.get(topic) ?? []) listener(notice);
  };
  return { runtime, store, deliver };
}

/** Advances the session until it parks, is done or sleeps. */
export async function advanceAll(runtime: DurableRuntime, ref: SessionRef): Promise<AdvanceResult> {
  for (;;) {
    const result = await runtime.advance(ref);
    if (result.kind !== "continue") return result;
  }
}
