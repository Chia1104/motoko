// Each test expects what the durable docs' "What it runs" says under "The provider session": the id a session's model
// requests give pi-ai as `sessionId`, and when the runtime frees what pi-ai keeps for it.
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai/session-resources";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDelegate, defineTool, InstanceClosedError } from "@chia1104/motoko-core";

import { ProviderSessions } from "../src/engine/provider-sessions.ts";
import { createDurableRuntime, memoryLiveChannel, memorySessionStore } from "../src/index.ts";
import type {
  DurableReport,
  DurableRuntimeOptions,
  DurableUsage,
  LiveChannel,
  SessionRef,
  SessionStore,
} from "../src/index.ts";

import { advanceAll, long, noted, pollUntil, read, runEnds } from "./helpers.ts";

const lookup = defineTool({
  name: "lookup",
  description: "Look a word up",
  tier: "read",
  parameters: z.object({ word: z.string() }),
  execute: async ({ word }) => ({ text: `${word}: a word` }),
});
const researcher = defineAgent({ kind: "researcher", instructions: "You research.", tools: [] });
const research = defineDelegate({ name: "research", description: "Research", tier: "read", agent: researcher });
const reader = defineAgent({ kind: "reader", instructions: "You look things up.", tools: [lookup, research] });

const hello = fauxAssistantMessage("Hello.");

/** What one request gave the provider. */
interface Sent {
  readonly sessionId: string | undefined;
  readonly cacheRetention: string | undefined;
  readonly messages: readonly Message[];
}

/** pi-ai's faux provider answering with `replies`, and what each request gave it. */
function provider(replies: readonly FauxResponseStep[]) {
  const faux = fauxProvider();
  const sent: Sent[] = [];
  faux.setResponses(
    replies.map((reply): FauxResponseStep => (context, options, state, model) => {
      sent.push({
        sessionId: options?.sessionId,
        cacheRetention: options?.cacheRetention,
        messages: structuredClone(context.messages),
      });
      return typeof reply === "function" ? reply(context, options, state, model) : reply;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    models,
    sent,
    model: { provider: faux.provider.id, modelId: faux.getModel().id },
    /** How many requests reached the provider, those it saw aborted included. */
    calls: () => faux.state.callCount,
  };
}

function runtimeOf(
  store: SessionStore,
  { models, model }: ReturnType<typeof provider>,
  options: Partial<Pick<DurableRuntimeOptions<object>, "start" | "retry" | "onReport" | "onUsage" | "live">> = {},
) {
  return createDurableRuntime({ agents: [reader], store, models, defaultModel: model, ports: {}, ...options });
}

/** A reply that waits until its request is stopped, calling `stopped` then. */
function hanging(stopped: () => void = () => undefined): { reply: FauxResponseStep; requested: Promise<void> } {
  let requested!: () => void;
  return {
    requested: new Promise((resolve) => {
      requested = resolve;
    }),
    reply: (_context, options) =>
      new Promise((resolve) => {
        requested();
        const stop = () => {
          stopped();
          resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "aborted" }));
        };
        if (options?.signal?.aborted === true) stop();
        else options?.signal?.addEventListener("abort", stop, { once: true });
      }),
  };
}

/** Records the ids pi-ai's `cleanupSessionResources` frees, until the returned `unregister`. */
function freeing(cleanup: (id: string | undefined) => void = () => undefined) {
  const freed: (string | undefined)[] = [];
  const unregister = registerSessionResourceCleanup((id) => {
    freed.push(id);
    cleanup(id);
  });
  return { freed, unregister };
}

const idOf = async (store: SessionStore, ref: SessionRef) =>
  (await store.read(ref.scope, ref.sessionId))?.doc.providerSessionId;
const textsOf = (messages: readonly Message[], role: "user" | "assistant") =>
  messages.flatMap((message) =>
    message.role !== role || typeof message.content === "string"
      ? []
      : [message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")],
  );

describe("the provider session a durable session's model requests name", () => {
  it("names one id in every request of a session, across a tool round, a resend, a restart and another worker", async () => {
    const store = memorySessionStore();
    const replies = provider([
      fauxAssistantMessage(fauxToolCall("lookup", { word: "apple" }, { id: "l-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      fauxAssistantMessage("An apple is a fruit."),
      hello,
    ]);
    const first = runtimeOf(store, replies, { retry: { baseDelayMs: 1 } });
    let ref: SessionRef;
    try {
      const instance = first.get(reader, "a");
      const { id } = await instance.createSession();
      ref = { scope: instance.scope, sessionId: id };
      const session = instance.session(id);
      await session.submit({ text: "What is an apple?", requestId: "m1" });
      await read(session, runEnds(1)).done;
    } finally {
      await first.close();
    }
    // After a restart, two workers on the same store take the next run's steps in turn.
    const workers = [0, 1].map(() => runtimeOf(store, replies, { start: () => undefined }));
    try {
      await workers[0]!.get(reader, "a").session(ref.sessionId).submit({ text: "Hi", requestId: "m2" });
      for (let step = 0; (await workers[step % 2]!.advance(ref)).kind === "continue"; step++);
    } finally {
      await Promise.all(workers.map((worker) => worker.close()));
    }
    const id = await idOf(store, ref);
    expect(id).toEqual(expect.any(String));
    expect(id).not.toBe(ref.sessionId);
    expect(replies.sent.map(({ sessionId }) => sessionId)).toEqual([id, id, id, id]);
    expect(textsOf(replies.sent[3]!.messages, "assistant")).toEqual(["", "An apple is a fruit."]);
  });

  it("keeps each session's provider session its own, a delegate's child session's too", async () => {
    const store = memorySessionStore();
    const replies = provider([
      fauxAssistantMessage(fauxToolCall("research", { task: "Find apples" }, { id: "d-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Apples are fruit."),
      fauxAssistantMessage("They are fruit."),
      hello,
    ]);
    const runtime = runtimeOf(store, replies);
    try {
      const instance = runtime.get(reader, "a");
      const one = await instance.createSession();
      const other = await instance.createSession();
      await instance.session(one.id).submit({ text: "Research apples", requestId: "m1" });
      await read(instance.session(one.id), runEnds(1)).done;
      await instance.session(other.id).submit({ text: "Hi", requestId: "m2" });
      await read(instance.session(other.id), runEnds(1)).done;
      const sessions = await store.list(instance.scope);
      const child = sessions.find(({ doc }) => doc.parent !== undefined)!;
      const ids = [one.id, child.id, other.id].map((id) => sessions.find((session) => session.id === id)!.doc);
      const [root, delegated, apart] = ids.map((doc) => doc.providerSessionId);
      expect(new Set([root, delegated, apart]).size).toBe(3);
      expect(replies.sent.map(({ sessionId }) => sessionId)).toEqual([root, delegated, root, apart]);
    } finally {
      await runtime.close();
    }
  });

  it("reads the provider's cache in a session's later request, and never another session's", async () => {
    const store = memorySessionStore();
    const replies = provider([hello, fauxAssistantMessage("Fine."), hello]);
    const usage: DurableUsage[] = [];
    const runtime = runtimeOf(store, replies, { onUsage: (spent) => void usage.push(spent) });
    try {
      const instance = runtime.get(reader, "a");
      const one = instance.session((await instance.createSession()).id);
      const other = instance.session((await instance.createSession()).id);
      await one.submit({ text: "Hi", requestId: "m1" });
      await read(one, runEnds(1)).done;
      await one.submit({ text: "How are you?", requestId: "m2" });
      await read(one, runEnds(2)).done;
      await other.submit({ text: "Hi", requestId: "m3" });
      await read(other, runEnds(1)).done;
      expect(usage.map(({ sessionId }) => sessionId)).toEqual([one.id, one.id, other.id]);
      const [first, later, apart] = usage.map((spent) => spent.usage);
      expect(first).toMatchObject({ cacheRead: 0 });
      expect(later!.cacheRead).toBeGreaterThan(0);
      // The other session's first request is the first one's, word for word, and reads none of its cache.
      expect(replies.sent[2]!.messages.map(({ role }) => role)).toEqual(["system", "user"]);
      expect(apart).toMatchObject({ cacheRead: 0, cacheWrite: first!.cacheWrite });
    } finally {
      await runtime.close();
    }
  });

  it("gives a compaction's summary request the session's id, with caching off", async () => {
    const store = memorySessionStore();
    const replies = provider([noted, noted, fauxAssistantMessage("SUMMARY: two notes."), hello]);
    const runtime = runtimeOf(store, replies);
    try {
      const instance = runtime.get(reader, "a");
      const { id } = await instance.createSession();
      const session = instance.session(id);
      const reading = read(session, (events) => events.at(-1)?.type === "compaction:end");
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await read(session, runEnds(2)).done;
      await session.compact();
      await reading.done;
      await session.submit({ text: "Hi", requestId: "m3" });
      await read(session, runEnds(3)).done;
      const provided = await idOf(store, { scope: instance.scope, sessionId: id });
      expect(replies.sent.map(({ sessionId, cacheRetention }) => [sessionId, cacheRetention])).toEqual([
        [provided, undefined],
        [provided, undefined],
        [provided, "none"],
        [provided, undefined],
      ]);
    } finally {
      await runtime.close();
    }
  });
});

describe("a durable session's provider session when steps run twice or the session is older", () => {
  it("commits once a step two workers take at once, and sends what was committed next, under the same id", async () => {
    const store = memorySessionStore();
    const replies = provider([fauxAssistantMessage("First."), fauxAssistantMessage("Second."), hello]);
    const usage: DurableUsage[] = [];
    const runtime = runtimeOf(store, replies, { start: () => undefined, onUsage: (spent) => void usage.push(spent) });
    try {
      const instance = runtime.get(reader, "a");
      const { id } = await instance.createSession();
      const ref = { scope: instance.scope, sessionId: id };
      const session = instance.session(id);
      await session.submit({ text: "Hi", requestId: "m1" });
      await Promise.all([runtime.advance(ref), runtime.advance(ref)]);
      await advanceAll(runtime, ref);
      await session.submit({ text: "Again", requestId: "m2" });
      await advanceAll(runtime, ref);
      const log = await store.entries(instance.scope, id, 0);
      const committed = log.flatMap(({ entry }) => (entry.type === "assistant" ? [entry.message] : []));
      const [kept, last] = textsOf(committed, "assistant");
      expect(["First.", "Second."]).toContain(kept);
      expect(last).toBe("Hello.");
      expect(replies.sent).toHaveLength(3);
      expect(textsOf(replies.sent[2]!.messages, "assistant")).toEqual([kept]);
      const provided = await idOf(store, ref);
      expect(replies.sent.map(({ sessionId }) => sessionId)).toEqual([provided, provided, provided]);
      expect(usage[2]!.usage.cacheRead).toBeGreaterThan(0);
    } finally {
      await runtime.close();
    }
  });

  it("gives a session made before the runtime kept a provider session one, in a commit of its own, once on two workers", async () => {
    const base = memorySessionStore();
    // The provider session of every commit that landed.
    const committed: (string | undefined)[] = [];
    const store: SessionStore = {
      ...base,
      async commit(scope, id, change) {
        const landed = await base.commit(scope, id, change);
        if (landed) committed.push(change.doc.providerSessionId);
        return landed;
      },
    };
    const replies = provider([hello, hello]);
    const runtimes = [0, 1].map(() => runtimeOf(store, replies, { start: () => undefined }));
    try {
      const instance = runtimes[0]!.get(reader, "a");
      const older = async () => {
        const { id } = await instance.createSession();
        const made = (await store.read(instance.scope, id))!;
        const { providerSessionId: _kept, ...doc } = made.doc;
        await base.commit(instance.scope, id, { version: made.version, doc, entries: [] });
        await instance.session(id).submit({ text: "Hi", requestId: "m1" });
        committed.length = 0;
        return { scope: instance.scope, sessionId: id };
      };

      // Its first step only commits the id, with no entry, and sends nothing.
      const one = await older();
      const head = (await store.read(one.scope, one.sessionId))!.doc.head;
      expect(await runtimes[0]!.advance(one)).toEqual({ kind: "continue" });
      expect(replies.sent).toEqual([]);
      expect((await store.read(one.scope, one.sessionId))!.doc.head).toBe(head);
      const first = await idOf(store, one);
      expect(committed).toEqual([first]);
      await advanceAll(runtimes[0]!, one);
      expect(replies.sent.map(({ sessionId }) => sessionId)).toEqual([first]);

      // Two workers that take its first step at once commit one id, which both send.
      const other = await older();
      await Promise.all(runtimes.map((runtime) => runtime.advance(other)));
      await advanceAll(runtimes[1]!, other);
      const second = await idOf(store, other);
      expect(new Set(committed)).toEqual(new Set([second]));
      expect(second).not.toBe(first);
      expect(replies.sent.map(({ sessionId }) => sessionId)).toEqual([first, second]);
    } finally {
      await Promise.all(runtimes.map((runtime) => runtime.close()));
    }
  });
});

describe("what the durable runtime frees of a session's provider session", () => {
  it("frees a deleted session's and its child's, its own once its request in flight returns, and no other's", async () => {
    const { freed, unregister } = freeing();
    let freedAtStop: (string | undefined)[] | undefined;
    const hang = hanging(() => {
      freedAtStop = [...freed];
    });
    const store = memorySessionStore();
    const replies = provider([
      hello,
      fauxAssistantMessage(fauxToolCall("research", { task: "Find apples" }, { id: "d-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Apples are fruit."),
      hang.reply,
    ]);
    const runtime = runtimeOf(store, replies);
    try {
      const instance = runtime.get(reader, "a");
      const other = instance.session((await instance.createSession()).id);
      await other.submit({ text: "Hi", requestId: "m1" });
      await read(other, runEnds(1)).done;
      const root = instance.session((await instance.createSession()).id);
      await root.submit({ text: "Research apples", requestId: "m2" });
      await hang.requested;
      const sessions = await store.list(instance.scope);
      const idOfSession = (match: (session: (typeof sessions)[number]) => boolean) =>
        sessions.find(match)!.doc.providerSessionId;
      const [own, child] = [
        idOfSession(({ id }) => id === root.id),
        idOfSession(({ doc }) => doc.parent !== undefined),
      ];
      expect(freed).toEqual([]);
      await root.delete();
      await pollUntil(() => freed.includes(own));
      expect(freedAtStop).toEqual([child]);
      expect(freed).toEqual([child, own]);
    } finally {
      unregister();
      await runtime.close();
    }
  });

  it("frees one that two runtimes of the process share only once neither is open, nor has a request in flight", async () => {
    const { freed, unregister } = freeing();
    let answer!: () => void;
    const held: FauxResponseStep = () =>
      new Promise((resolve) => {
        answer = () => resolve(fauxAssistantMessage("Later."));
      });
    const store = memorySessionStore();
    const replies = provider([hello, held]);
    const [first, second] = [0, 1].map(() => runtimeOf(store, replies, { start: () => undefined })) as [
      ReturnType<typeof runtimeOf>,
      ReturnType<typeof runtimeOf>,
    ];
    try {
      const instance = first.get(reader, "a");
      const { id } = await instance.createSession();
      const ref = { scope: instance.scope, sessionId: id };
      await instance.session(id).submit({ text: "Hi", requestId: "m1" });
      await advanceAll(first, ref);
      await instance.session(id).submit({ text: "Again", requestId: "m2" });
      // The second runtime takes the next step, whose request is in flight as the first closes.
      const going = advanceAll(second, ref);
      await pollUntil(() => replies.sent.length === 2);
      await first.close();
      expect(freed).toEqual([]);
      answer();
      await going;
      expect(freed).toEqual([]);
      await second.close();
      expect(freed).toEqual([await idOf(store, ref)]);
    } finally {
      unregister();
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("keeps a bounded record, freeing the least recently used provider session with no request in flight", () => {
    const { freed, unregister } = freeing();
    const sessions = new ProviderSessions(2);
    const runtime = { closing: new AbortController(), report: () => undefined };
    const ref = (sessionId: string) => ({ scope: { kind: "reader", name: "a" }, sessionId });
    try {
      const going = sessions.sending(runtime, ref("1"), "p1");
      sessions.sending(runtime, ref("2"), "p2")();
      sessions.sending(runtime, ref("3"), "p3")();
      expect(freed).toEqual(["p2"]);
      going();
      sessions.sending(runtime, ref("1"), "p1")();
      sessions.sending(runtime, ref("4"), "p4")();
      expect(freed).toEqual(["p2", "p3"]);
      sessions.closed(runtime);
      expect(freed).toEqual(["p2", "p3", "p1", "p4"]);
    } finally {
      unregister();
    }
  });

  it("frees a record over its bound as a request returns, once every request kept it busy", () => {
    const { freed, unregister } = freeing();
    const sessions = new ProviderSessions(1);
    const runtime = { closing: new AbortController(), report: () => undefined };
    const ref = (sessionId: string) => ({ scope: { kind: "reader", name: "a" }, sessionId });
    try {
      const first = sessions.sending(runtime, ref("1"), "p1");
      const second = sessions.sending(runtime, ref("2"), "p2");
      expect(freed).toEqual([]);
      first();
      expect(freed).toEqual(["p1"]);
      second();
      expect(freed).toEqual(["p1"]);
    } finally {
      unregister();
    }
  });

  it("reports a cleanup that throws to the runtime that sent the provider session's latest request", () => {
    const failure = new Error("The socket would not close");
    const { unregister } = freeing(() => {
      throw failure;
    });
    const sessions = new ProviderSessions(1);
    const reports = { a: [] as DurableReport[], b: [] as DurableReport[] };
    const runtime = (name: "a" | "b") => ({
      closing: new AbortController(),
      report: (report: DurableReport) => void reports[name].push(report),
    });
    const [a, b] = [runtime("a"), runtime("b")];
    const ref = (name: string) => ({ scope: { kind: "reader", name }, sessionId: "s" });
    try {
      sessions.sending(a, ref("a"), "p1")();
      sessions.sending(b, ref("b"), "p2")();
      expect(reports).toEqual({
        a: [{ ...ref("a"), kind: "cleanup_failed", error: expect.any(AggregateError) }],
        b: [],
      });
      sessions.closed(a);
      sessions.closed(b);
    } finally {
      unregister();
    }
  });

  it("hands the reports of a runtime that closes to another that holds the provider session", () => {
    const failure = new Error("The socket would not close");
    const { unregister } = freeing(() => {
      throw failure;
    });
    const sessions = new ProviderSessions(10);
    const reports = { a: [] as DurableReport[], b: [] as DurableReport[] };
    const runtime = (name: "a" | "b") => ({
      closing: new AbortController(),
      report: (report: DurableReport) => void reports[name].push(report),
    });
    const [a, b] = [runtime("a"), runtime("b")];
    const ref = { scope: { kind: "reader", name: "a" }, sessionId: "s" };
    try {
      sessions.sending(a, ref, "p1")();
      // The second runtime sends the latest request, then closes while the first still holds the provider session.
      sessions.sending(b, ref, "p1")();
      sessions.closed(b);
      expect(reports).toEqual({ a: [], b: [] });
      sessions.closed(a);
      expect(reports).toEqual({ a: [{ ...ref, kind: "cleanup_failed", error: expect.any(AggregateError) }], b: [] });
    } finally {
      unregister();
    }
  });

  it("keeps a runtime that closed out of the provider sessions another holds, whatever it sends after", () => {
    const failure = new Error("The socket would not close");
    const { unregister } = freeing(() => {
      throw failure;
    });
    const sessions = new ProviderSessions(10);
    const reports = { a: [] as DurableReport[], b: [] as DurableReport[] };
    const runtime = (name: "a" | "b") => ({
      closing: new AbortController(),
      report: (report: DurableReport) => void reports[name].push(report),
    });
    const [a, b] = [runtime("a"), runtime("b")];
    const ref = { scope: { kind: "reader", name: "a" }, sessionId: "s" };
    try {
      sessions.sending(a, ref, "p1")();
      b.closing.abort();
      sessions.closed(b);
      // A request the closed runtime sends late, as after a `modelsFor` that outlasted its close.
      sessions.sending(b, ref, "p1")();
      sessions.closed(a);
      expect(reports).toEqual({ a: [{ ...ref, kind: "cleanup_failed", error: expect.any(AggregateError) }], b: [] });
    } finally {
      unregister();
    }
  });

  it("sends and counts no request for a runtime that closed while it resolved the session's models", async () => {
    const { freed, unregister } = freeing();
    const replies = provider([hello]);
    let resolved!: () => void;
    const resolving = new Promise<void>((resolve) => {
      resolved = resolve;
    });
    let asked!: () => void;
    const asking = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const runtime = createDurableRuntime({
      agents: [reader],
      store: memorySessionStore(),
      modelsFor: async () => {
        asked();
        await resolving;
        return replies.models;
      },
      defaultModel: replies.model,
      ports: {},
      start: () => undefined,
    });
    try {
      const instance = runtime.get(reader, "a");
      const { id } = await instance.createSession();
      await instance.session(id).submit({ text: "Hi", requestId: "m1" });
      const step = runtime.advance({ scope: instance.scope, sessionId: id });
      await asking;
      await runtime.close();
      resolved();
      await expect(step).rejects.toBeInstanceOf(InstanceClosedError);
      expect(replies.calls()).toBe(0);
      // A request the closed runtime counted would have been freed once it returned.
      expect(freed).toEqual([]);
    } finally {
      unregister();
    }
  });

  it("tells two sessions of one scope and id in two stores apart by their provider sessions", async () => {
    const { freed, unregister } = freeing();
    const replies = provider([hello, hello]);
    const stores = [memorySessionStore(), memorySessionStore()] as const;
    const [one, other] = stores.map((store) => runtimeOf(store, replies)) as [
      ReturnType<typeof runtimeOf>,
      ReturnType<typeof runtimeOf>,
    ];
    try {
      const { scope } = one.get(reader, "a");
      const { id } = await one.get(reader, "a").createSession();
      const ref = { scope, sessionId: id };
      // The other store holds a copy of the session, as one restored from a backup made before the runtime kept a
      // provider session, so it takes its own.
      const { providerSessionId: _kept, ...doc } = (await stores[0].read(scope, id))!.doc;
      await stores[1].create(scope, { id, doc });
      for (const runtime of [one, other]) {
        const session = runtime.get(reader, "a").session(id);
        await session.submit({ text: "Hi", requestId: "m1" });
        await read(session, runEnds(1)).done;
      }
      const [first, second] = await Promise.all(stores.map((store) => idOf(store, ref)));
      expect(first).not.toBe(second);
      await other.get(reader, "a").session(id).delete();
      expect(freed).toEqual([second]);
      await Promise.all([one.close(), other.close()]);
      expect(freed).toEqual([second, first]);
    } finally {
      unregister();
      await Promise.all([one.close(), other.close()]);
    }
  });

  it("counts a request as returned even when the live channel's unsubscribe throws", async () => {
    const { freed, unregister } = freeing();
    const channel = memoryLiveChannel();
    let fail = true;
    const live: LiveChannel = {
      publish: (topic, notice) => channel.publish(topic, notice),
      subscribe: (topic, listener) => {
        const unsubscribe = channel.subscribe(topic, listener);
        return () => {
          void unsubscribe();
          if (fail) {
            fail = false;
            throw new Error("The channel would not let go");
          }
        };
      },
    };
    const store = memorySessionStore();
    const replies = provider([hello]);
    const reports: DurableReport[] = [];
    const runtime = runtimeOf(store, replies, {
      start: () => undefined,
      live,
      onReport: (report) => reports.push(report),
    });
    try {
      const instance = runtime.get(reader, "a");
      const { id } = await instance.createSession();
      const ref = { scope: instance.scope, sessionId: id };
      await instance.session(id).submit({ text: "Hi", requestId: "m1" });
      await advanceAll(runtime, ref);
      expect(replies.calls()).toBe(1);
      expect(reports).toEqual([
        expect.objectContaining({ kind: "live_failed", error: new Error("The channel would not let go") }),
      ]);
      const provided = await idOf(store, ref);
      await instance.session(id).delete();
      expect(freed).toEqual([provided]);
    } finally {
      unregister();
      await runtime.close();
    }
  });

  it("frees every one this process sent requests for as the runtime closes, each once its request returns", async () => {
    const { freed, unregister } = freeing();
    let freedAtStop: (string | undefined)[] | undefined;
    const hang = hanging(() => {
      freedAtStop = [...freed];
    });
    const store = memorySessionStore();
    const runtime = runtimeOf(store, provider([hello, hang.reply]));
    try {
      const instance = runtime.get(reader, "a");
      const refOf = (sessionId: string) => ({ scope: instance.scope, sessionId });
      const done = instance.session((await instance.createSession()).id);
      await done.submit({ text: "Hi", requestId: "m1" });
      await read(done, runEnds(1)).done;
      const going = instance.session((await instance.createSession()).id);
      await going.submit({ text: "Hi", requestId: "m2" });
      await hang.requested;
      // A session that sent no request has nothing to free.
      await instance.createSession();
      const [answered, asking] = await Promise.all([done.id, going.id].map((id) => idOf(store, refOf(id))));
      await runtime.close();
      expect(freedAtStop).toEqual([answered]);
      expect(freed).toEqual([answered, asking]);
    } finally {
      unregister();
      await runtime.close();
    }
  });

  it("reports a cleanup that throws as cleanup_failed, and leaves every committed conversation as it was", async () => {
    const failure = new Error("The socket would not close");
    const { unregister } = freeing(() => {
      throw failure;
    });
    const store = memorySessionStore();
    const replies = provider([hello, hello, fauxAssistantMessage("Fine.")]);
    const reports: DurableReport[] = [];
    const usage: DurableUsage[] = [];
    const runtime = runtimeOf(store, replies, {
      onReport: (report) => void reports.push(report),
      onUsage: (spent) => void usage.push(spent),
    });
    try {
      const instance = runtime.get(reader, "a");
      const gone = instance.session((await instance.createSession()).id);
      const kept = instance.session((await instance.createSession()).id);
      for (const session of [gone, kept]) {
        await session.submit({ text: "Hi", requestId: "m1" });
        await read(session, runEnds(1)).done;
      }
      const before = await store.entries(instance.scope, kept.id, 0);
      await gone.delete();
      expect(reports).toEqual([
        { scope: instance.scope, sessionId: gone.id, kind: "cleanup_failed", error: expect.any(AggregateError) },
      ]);
      expect((reports[0] as { error: AggregateError }).error.errors).toEqual([failure]);
      await kept.submit({ text: "How are you?", requestId: "m2" });
      await read(kept, runEnds(2)).done;
      expect((await store.entries(instance.scope, kept.id, 0)).slice(0, before.length)).toEqual(before);
      expect(usage.at(-1)!.usage.cacheRead).toBeGreaterThan(0);
    } finally {
      unregister();
      await runtime.close();
    }
  });
});
