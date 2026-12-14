// Each test expects what the durable docs' "The session store and the live channel" says under "The live channel": an
// unsubscribe that throws or rejects fails no step or reader, the runtime reports it as `live_failed`, and a step's work
// or a reader that has ended hears no more notices, even from a channel that never let it go. A subscribe that throws
// fails the step before it claims an unsafe call, and a listener the channel kept as it threw hears nothing.
import { getEventListeners } from "node:events";

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDeferredTool, defineTool, InstanceClosedError } from "@chia1104/motoko-core";
import type { AgentDefinition, DeliverReply, OutgoingReply, ReplyAddress } from "@chia1104/motoko-core";

import { Engine } from "../src/engine/engine.ts";
import { createDurableRuntime, memoryLiveChannel, memorySessionStore, topicOf } from "../src/index.ts";
import type { DurableReport, DurableRuntimeOptions, LiveChannel, SessionStore } from "../src/index.ts";

import { advanceAll, ALICE, long, noted } from "./helpers.ts";

const LET_GO = new Error("The channel would not let go");

interface Failure {
  readonly how: "throws" | "rejects";
  readonly when: "before" | "after";
}

const FAILURES: readonly Failure[] = [
  { how: "throws", when: "after" },
  { how: "rejects", when: "after" },
  { how: "throws", when: "before" },
  { how: "rejects", when: "before" },
];

/** A memory live channel whose every unsubscribe fails as `failure` says, before or after it lets its listener go. */
function failing({ how, when }: Failure) {
  const channel = memoryLiveChannel();
  let unsubscribes = 0;
  const live: LiveChannel = {
    publish: (topic, notice) => channel.publish(topic, notice),
    subscribe: (topic, listener) => {
      const unsubscribe = channel.subscribe(topic, listener);
      return () => {
        unsubscribes += 1;
        if (when === "after") void unsubscribe();
        if (how === "throws") throw LET_GO;
        return Promise.reject(LET_GO);
      };
    },
  };
  return { live, channel, unsubscribes: () => unsubscribes };
}

/** A runtime on `live` whose steps the test takes itself, so a step that throws fails the test. */
function runtimeOn(
  live: LiveChannel,
  agent: AgentDefinition,
  replies: readonly FauxResponseStep[],
  options: { store?: SessionStore; deliverReply?: DeliverReply } = {},
) {
  const faux = fauxProvider({ models: [{ id: "live", contextWindow: 128_000 }] });
  faux.setResponses([...replies]);
  const models = createModels();
  models.setProvider(faux.provider);
  const reports: DurableReport[] = [];
  const runtime = createDurableRuntime({
    agents: [agent],
    store: options.store ?? memorySessionStore(),
    live,
    models,
    defaultModel: { provider: faux.provider.id, modelId: "live" },
    ports: {},
    start: () => undefined,
    onReport: (report) => reports.push(report),
    ...(options.deliverReply !== undefined && { deliverReply: options.deliverReply }),
  });
  return { runtime, reports, requests: () => faux.state.callCount };
}

/** Lets a rejected unsubscribe's report arrive. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** One `live_failed` report for each unsubscribe, and nothing else. */
const reportedEach = (unsubscribes: number) =>
  Array.from({ length: unsubscribes }, () => expect.objectContaining({ kind: "live_failed", error: LET_GO }));

const notes = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });

describe.each(FAILURES)("a step on a live channel whose unsubscribe $how $when it lets go", (failure) => {
  it("commits each model reply, tool result and deferred call's start once", async () => {
    const ran: string[] = [];
    const started: ReplyAddress[] = [];
    const lookup = defineTool({
      name: "lookup",
      description: "Look a word up",
      tier: "read",
      replay: "safe",
      parameters: z.object({ word: z.string() }),
      execute: async ({ word }) => {
        ran.push(`lookup ${word}`);
        return { text: `${word}: a word` };
      },
    });
    const send = defineTool({
      name: "send",
      description: "Send a mail",
      tier: "read",
      parameters: z.object({ to: z.string() }),
      execute: async ({ to }) => {
        ran.push(`send ${to}`);
        return { text: `sent to ${to}` };
      },
    });
    const ask = defineDeferredTool({
      name: "ask",
      description: "Ask someone; the answer comes later",
      tier: "read",
      parameters: z.object({ question: z.string() }),
      async start(_args, { replyTo }) {
        started.push(replyTo);
      },
    });
    const agent = defineAgent({ kind: "worker", instructions: "You work.", tools: [lookup, send, ask] });
    const { live, unsubscribes } = failing(failure);
    const store = memorySessionStore();
    const { runtime, reports, requests } = runtimeOn(
      live,
      agent,
      [
        fauxAssistantMessage(
          [
            fauxToolCall("lookup", { word: "tide" }, { id: "lookup-1" }),
            fauxToolCall("send", { to: "bob" }, { id: "send-1" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(fauxToolCall("ask", { question: "Why?" }, { id: "ask-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Done."),
      ],
      { store },
    );
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const ref = { scope: instance.scope, sessionId: session.id };
      await session.submit({ text: "Look up tide, mail Bob, then ask", requestId: "m1" });
      await advanceAll(runtime, ref);
      expect(started).toHaveLength(1);
      const { toolCallId, token } = started[0]!;
      await session.reply({ toolCallId, token, text: "Because." });
      await advanceAll(runtime, ref);
      await settled();
      expect(requests()).toBe(3);
      expect(ran).toEqual(["lookup tide", "send bob"]);
      expect(started).toHaveLength(1);
      const entries = (await store.entries(ref.scope, ref.sessionId, 0)).map(({ entry }) => entry);
      expect(entries.flatMap((entry) => (entry.type === "result" ? [[entry.toolCallId, entry.status]] : []))).toEqual([
        ["lookup-1", "ok"],
        ["send-1", "ok"],
        ["ask-1", "ok"],
      ]);
      expect(entries.at(-1)).toMatchObject({ type: "end", reason: "done" });
      expect(unsubscribes()).toBeGreaterThan(0);
      expect(reports).toEqual(reportedEach(unsubscribes()));
    } finally {
      await runtime.close();
    }
  });

  it("commits a compaction's summary once", async () => {
    const { live, unsubscribes } = failing(failure);
    const store = memorySessionStore();
    const { runtime, reports, requests } = runtimeOn(
      live,
      notes,
      [noted, noted, fauxAssistantMessage("SUMMARY: two notes.")],
      { store },
    );
    try {
      const instance = runtime.get(notes, "a");
      const session = instance.session((await instance.createSession()).id);
      const ref = { scope: instance.scope, sessionId: session.id };
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await advanceAll(runtime, ref);
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await advanceAll(runtime, ref);
      await session.compact();
      await advanceAll(runtime, ref);
      await settled();
      expect(requests()).toBe(3);
      const entries = (await store.entries(ref.scope, ref.sessionId, 0)).map(({ entry }) => entry);
      expect(entries.filter((entry) => entry.type === "compaction")).toEqual([
        expect.objectContaining({ summary: "SUMMARY: two notes." }),
      ]);
      expect(reports).toEqual(reportedEach(unsubscribes()));
    } finally {
      await runtime.close();
    }
  });

  it("delivers an ask's answer once", async () => {
    const deliveries: OutgoingReply[] = [];
    const deliverReply: DeliverReply = async (reply) => void deliveries.push(reply);
    const { live, unsubscribes } = failing(failure);
    const store = memorySessionStore();
    const { runtime, reports } = runtimeOn(live, notes, [fauxAssistantMessage("Because.")], { store, deliverReply });
    try {
      const instance = runtime.get(notes, "a");
      const session = instance.session((await instance.createSession()).id);
      const ref = { scope: instance.scope, sessionId: session.id };
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await advanceAll(runtime, ref);
      await settled();
      expect(deliveries).toEqual([{ to: ALICE, text: "Because.", isError: false }]);
      expect((await store.read(ref.scope, ref.sessionId))?.doc.replies).toBeUndefined();
      expect(reports).toEqual(reportedEach(unsubscribes()));
    } finally {
      await runtime.close();
    }
  });

  it("reads the store for no notice that comes after its work ended", async () => {
    const { live, channel } = failing(failure);
    const store = memorySessionStore();
    let reads = 0;
    const counted: SessionStore = {
      ...store,
      read: async (scope, id) => {
        reads += 1;
        return store.read(scope, id);
      },
    };
    const { runtime } = runtimeOn(live, notes, [noted], { store: counted });
    try {
      const instance = runtime.get(notes, "a");
      const session = instance.session((await instance.createSession()).id);
      const ref = { scope: instance.scope, sessionId: session.id };
      await session.submit({ text: "A note", requestId: "m1" });
      await advanceAll(runtime, ref);
      await settled();
      reads = 0;
      void channel.publish(topicOf(ref.scope, ref.sessionId), { type: "changed" });
      await settled();
      expect(reads).toBe(0);
    } finally {
      await runtime.close();
    }
  });
});

describe.each(FAILURES)("a reader on a live channel whose unsubscribe $how $when it lets go", (failure) => {
  it("settles a wait with its outcome", async () => {
    const { live, unsubscribes } = failing(failure);
    const { runtime, reports } = runtimeOn(live, notes, [noted]);
    try {
      const instance = runtime.get(notes, "a");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "A note", requestId: "m1" });
      await advanceAll(runtime, { scope: instance.scope, sessionId: session.id });
      expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Noted." });
      await settled();
      expect(reports).toEqual(reportedEach(unsubscribes()));
    } finally {
      await runtime.close();
    }
  });

  it("stops a wait with InstanceClosedError as the runtime closes", async () => {
    const { live, unsubscribes } = failing(failure);
    const { runtime, reports } = runtimeOn(live, notes, [noted]);
    const instance = runtime.get(notes, "a");
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "A note", requestId: "m1" });
    const waiting = session.wait(submissionId);
    await settled();
    await runtime.close();
    await expect(waiting).rejects.toBeInstanceOf(InstanceClosedError);
    await settled();
    expect(unsubscribes()).toBe(1);
    expect(reports).toEqual(reportedEach(1));
  });

  it("ends the events its caller stops", async () => {
    const { live, unsubscribes } = failing(failure);
    const { runtime, reports } = runtimeOn(live, notes, [noted]);
    try {
      const instance = runtime.get(notes, "a");
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "A note", requestId: "m1" });
      await advanceAll(runtime, { scope: instance.scope, sessionId: session.id });
      await settled();
      reports.length = 0;
      const before = unsubscribes();
      const stop = new AbortController();
      const events = session.events({ signal: stop.signal })[Symbol.asyncIterator]();
      expect((await events.next()).done).toBe(false);
      stop.abort();
      await events.return?.();
      await settled();
      expect(unsubscribes() - before).toBe(1);
      expect(reports).toEqual(reportedEach(1));
    } finally {
      await runtime.close();
    }
  });
});

/** An engine on `live`, to watch a session without a runtime around it. */
const engineOn = (live: LiveChannel, reports: DurableReport[], store: SessionStore = memorySessionStore()) =>
  new Engine(
    {
      agents: [notes],
      store,
      live,
      models: createModels(),
      defaultModel: { provider: "faux", modelId: "live" },
      ports: {},
      onReport: (report) => reports.push(report),
    } as DurableRuntimeOptions<unknown>,
    () => undefined,
  );
const watched = { scope: { kind: "notes", name: "a" }, sessionId: "s-1" };

describe.each(FAILURES)("the engine's watch on a live channel whose unsubscribe $how $when it lets go", (failure) => {
  const ref = watched;

  it("leaves no listener on the runtime's closing signal once a work ends", async () => {
    const { live } = failing(failure);
    const reports: DurableReport[] = [];
    const engine = engineOn(live, reports);
    engine.work(ref, undefined).end();
    await settled();
    expect(getEventListeners(engine.closing.signal, "abort")).toEqual([]);
    expect(reports).toEqual(reportedEach(1));
  });

  it("stops its listener before it unsubscribes, and unsubscribes once however often it is called", async () => {
    const { live, channel, unsubscribes } = failing(failure);
    const reports: DurableReport[] = [];
    const engine = engineOn(live, reports);
    const heard: string[] = [];
    const unsubscribe = engine.subscribe(ref, (notice) => heard.push(notice.type));
    void channel.publish(topicOf(ref.scope, ref.sessionId), { type: "changed" });
    unsubscribe();
    unsubscribe();
    void channel.publish(topicOf(ref.scope, ref.sessionId), { type: "changed" });
    await settled();
    expect(heard).toEqual(["changed"]);
    expect(unsubscribes()).toBe(1);
    expect(reports).toEqual(reportedEach(1));
  });
});

describe("a live channel whose subscribe throws", () => {
  const REFUSED = new Error("The channel would not listen");

  it("fails the step before it claims an unsafe call, so the call runs once when the step is called again", async () => {
    const ran: string[] = [];
    const send = defineTool({
      name: "send",
      description: "Send a mail",
      tier: "read",
      parameters: z.object({ to: z.string() }),
      execute: async ({ to }) => {
        ran.push(to);
        return { text: `sent to ${to}` };
      },
    });
    const agent = defineAgent({ kind: "mailer", instructions: "You send mail.", tools: [send] });
    const channel = memoryLiveChannel();
    // The channel refuses the subscribe after the model's reply, which the tool's step makes.
    let refusing = false;
    const live: LiveChannel = {
      publish: (topic, notice) => channel.publish(topic, notice),
      subscribe: (topic, listener) => {
        if (!refusing) return channel.subscribe(topic, listener);
        refusing = false;
        throw REFUSED;
      },
    };
    const store = memorySessionStore();
    const { runtime } = runtimeOn(
      live,
      agent,
      [
        () => {
          refusing = true;
          return fauxAssistantMessage(fauxToolCall("send", { to: "bob" }, { id: "send-1" }), { stopReason: "toolUse" });
        },
        fauxAssistantMessage("Sent."),
      ],
      { store },
    );
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const ref = { scope: instance.scope, sessionId: session.id };
      const entries = async () => (await store.entries(ref.scope, ref.sessionId, 0)).map(({ entry }) => entry);
      await session.submit({ text: "Mail Bob", requestId: "m1" });
      await expect(advanceAll(runtime, ref)).rejects.toBe(REFUSED);
      expect(ran).toEqual([]);
      expect((await entries()).filter((entry) => entry.type === "claim")).toEqual([]);
      await advanceAll(runtime, ref);
      expect(ran).toEqual(["bob"]);
      const log = await entries();
      expect(log.flatMap((entry) => (entry.type === "result" ? [[entry.toolCallId, entry.status]] : []))).toEqual([
        ["send-1", "ok"],
      ]);
      expect(log.at(-1)).toMatchObject({ type: "end", reason: "done" });
    } finally {
      await runtime.close();
    }
  });

  it("stops a listener the channel kept as it threw, so it reads the store for no notice", async () => {
    const channel = memoryLiveChannel();
    const live: LiveChannel = {
      publish: (topic, notice) => channel.publish(topic, notice),
      subscribe: (topic, listener) => {
        void channel.subscribe(topic, listener);
        throw REFUSED;
      },
    };
    const store = memorySessionStore();
    let reads = 0;
    const counted: SessionStore = {
      ...store,
      read: async (scope, id) => {
        reads += 1;
        return store.read(scope, id);
      },
    };
    const engine = engineOn(live, [], counted);
    const heard: string[] = [];
    expect(() => engine.subscribe(watched, (notice) => heard.push(notice.type))).toThrow(REFUSED);
    expect(() => engine.work(watched, undefined)).toThrow(REFUSED);
    expect(getEventListeners(engine.closing.signal, "abort")).toEqual([]);
    await channel.publish(topicOf(watched.scope, watched.sessionId), { type: "changed" });
    await settled();
    expect(heard).toEqual([]);
    expect(reads).toBe(0);
  });

  it("starts no read for a notice the channel gave as it subscribed and threw", async () => {
    const live: LiveChannel = {
      publish: () => undefined,
      subscribe: (_topic, listener) => {
        listener({ type: "changed" });
        throw REFUSED;
      },
    };
    let reads = 0;
    const failing: SessionStore = {
      ...memorySessionStore(),
      read: async () => {
        reads += 1;
        throw new Error("The store failed to read");
      },
    };
    const engine = engineOn(live, [], failing);
    expect(() => engine.work(watched, undefined)).toThrow(REFUSED);
    await settled();
    expect(reads).toBe(0);
  });
});
