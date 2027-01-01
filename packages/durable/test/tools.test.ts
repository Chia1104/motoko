import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

import {
  defineAgent,
  defineDeferredTool,
  defineDelegate,
  defineState,
  defineTool,
  InstanceClosedError,
  modelCallId,
  noUsage,
} from "@chia1104/motoko-core";

import { memoryLiveChannel, memorySessionStore } from "../src/index.ts";
import type { DurableReport, LiveChannel, SessionRef, SessionStore } from "../src/index.ts";
import type { DeferEntry } from "../src/log.ts";

import { advanceAll, drivenRuntime, fauxRuntime, onFirst, read, runEnds, withAsker, pollUntil } from "./helpers.ts";
import type { FauxOptions } from "./helpers.ts";

/** What stops the process before a commit, as an `onFirst` hook. */
const processStops = async () => {
  throw new Error("the process stopped");
};

const researcher = defineAgent({ kind: "researcher", instructions: "You research.", tools: [] });
const research = defineDelegate({ name: "research", description: "Research", tier: "read", agent: researcher });
const delegator = defineAgent({ kind: "answers", instructions: "You answer.", tools: [research] });
const delegates = fauxAssistantMessage(fauxToolCall("research", { task: "Look" }, { id: "d-1" }), {
  stopReason: "toolUse",
});

describe("the durable runtime's tool calls", () => {
  it("starts a deferred call's work again with the same address after a crash before the call waits", async () => {
    const store = onFirst(memorySessionStore(), "wait", processStops);
    await withAsker({ store }, async ({ session, started, events }) => {
      await session.submit({ text: "Ask Bob why", requestId: "m1" });
      await events((read) => read.at(-1)?.type === "reply:wait");
      expect(started).toHaveLength(2);
      expect(started[1]).toEqual(started[0]);
      const { replyTo } = started[0]!;
      expect(await session.reply({ toolCallId: replyTo.toolCallId, token: replyTo.token, text: "Because." })).toEqual({
        outcome: "applied",
      });
      const read = await events((all) => all.at(-1)?.type === "run:end");
      expect(read.find((event) => event.type === "tool:end")).toMatchObject({ status: "ok" });
    });
  });

  it("reports a deferred call's cancel that throws, and ends the aborted run all the same", async () => {
    const reports: DurableReport[] = [];
    const cancel = async () => {
      throw new Error("Bob cannot be told.");
    };
    await withAsker({ cancel, onReport: (report) => reports.push(report) }, async ({ session, started, events }) => {
      await session.submit({ text: "Ask Bob why", requestId: "m1" });
      await events((read) => read.at(-1)?.type === "reply:wait");
      await session.abort();
      const read = await events((all) => all.at(-1)?.type === "run:end");
      expect(read.at(-1)).toMatchObject({ reason: "aborted" });
      const { toolCallId } = started[0]!.replyTo;
      expect(reports).toEqual([
        expect.objectContaining({ kind: "cancel_failed", toolCallId, error: new Error("Bob cannot be told.") }),
      ]);
    });
  });

  it("streams a call's running output at a pace, each update holding all of it, however often the tool adds to it", async () => {
    let updates = 0;
    const { promise: shown, resolve: show } = Promise.withResolvers<void>();
    const memory = memoryLiveChannel();
    const live: LiveChannel = {
      subscribe: memory.subscribe,
      publish(topic, notice) {
        if (notice.type === "live" && notice.event.type === "tool:update") {
          updates += 1;
          if (notice.event.output === "line\n".repeat(1_000)) show();
        }
        return memory.publish(topic, notice);
      },
    };
    const build = defineTool({
      name: "build",
      description: "Build the app",
      tier: "read",
      parameters: z.object({}),
      async execute(_args, { output }) {
        for (let line = 0; line < 1_000; line++) output("line\n");
        await shown;
        return { text: "built" };
      },
    });
    const agent = defineAgent({ kind: "builder", instructions: "You build.", tools: [build] });
    const { runtime } = fauxRuntime(
      agent,
      [
        fauxAssistantMessage(fauxToolCall("build", {}, { id: "b-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Built."),
      ],
      { live },
    );
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "Build it", requestId: "m1" });
      expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Built." });
      expect(updates).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("makes one child session for a delegate's call, and submits its task once, when two workers take each step at once", async () => {
    const store = memorySessionStore();
    const started: SessionRef[] = [];
    const { runtime } = fauxRuntime(delegator, [delegates], { store, start: (ref) => void started.push(ref) });
    try {
      const instance = runtime.get(delegator, "a");
      const { id } = await instance.createSession();
      await instance.session(id).submit({ text: "Research", requestId: "m1" });
      const ref = { scope: instance.scope, sessionId: id };
      await runtime.advance(ref);
      await Promise.all([runtime.advance(ref), runtime.advance(ref)]);
      await Promise.all([runtime.advance(ref), runtime.advance(ref)]);
      const children = (await store.list(instance.scope)).filter(({ doc }) => doc.parent !== undefined);
      expect(children.map(({ doc }) => [doc.agent, doc.parent])).toEqual([["researcher", { sessionId: id }]]);
      const inputs = (await store.entries(instance.scope, children[0]!.id, 0)).filter(
        ({ entry }) => entry.type === "user",
      );
      expect(inputs.map(({ entry }) => entry.type === "user" && entry.text)).toEqual(["Look"]);
      expect(children[0]!.doc.queue).toEqual([]);
      expect(started).toContainEqual({ scope: instance.scope, sessionId: children[0]!.id });
    } finally {
      await runtime.close();
    }
  });

  it("reads the logs of a delegate's child sessions once, when the last of them has answered", async () => {
    const researcher = defineAgent({ kind: "researcher", instructions: "You research.", tools: [] });
    const survey = defineDelegate({
      name: "survey",
      description: "Survey sources",
      tier: "read",
      parameters: z.object({ sources: z.array(z.string()) }),
      agents: [researcher],
      start: async ({ sources }) => ({
        tasks: sources.map((source) => ({ key: source, agent: researcher, task: source })),
      }),
      finish: async (_args, { answers }) => ({ text: answers.map(({ key, text }) => `${key}: ${text}`).join(", ") }),
    });
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [survey] });
    const { runtime, store } = drivenRuntime(agent, [
      fauxAssistantMessage(fauxToolCall("survey", { sources: ["a", "b", "c"] }, { id: "d-1" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Apples."),
      fauxAssistantMessage("Bread."),
      fauxAssistantMessage("Corn."),
      fauxAssistantMessage("All read."),
    ]);
    const entries = vi.spyOn(store, "entries");
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const ref = { scope: instance.scope, sessionId: session.id };
      await session.submit({ text: "Survey them", requestId: "m1" });
      expect(await advanceAll(runtime, ref)).toEqual({ kind: "park" });
      const children = (await store.list(instance.scope)).flatMap(({ id, doc }) => (doc.parent ? [id] : []));
      expect(children).toHaveLength(3);
      const readByParent: string[] = [];
      for (const child of children) {
        await advanceAll(runtime, { scope: instance.scope, sessionId: child });
        entries.mockClear();
        await advanceAll(runtime, ref);
        readByParent.push(...entries.mock.calls.map(([, id]) => id).filter((id) => id !== session.id));
      }
      expect(readByParent).toEqual(children);
      expect((await store.read(instance.scope, session.id))?.doc.run).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  it("makes no child session for a delegate's call whose run an abort ended as the call made it", async () => {
    const memory = memorySessionStore();
    const { promise: making, resolve: makes } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    // One worker's commit of the call's `delegate` entry waits until another has ended the run.
    const store: SessionStore = {
      ...memory,
      async commit(scope, id, change) {
        if (change.children !== undefined) {
          makes();
          await released;
        }
        return memory.commit(scope, id, change);
      },
    };
    // The test takes each step itself.
    const { runtime } = fauxRuntime(delegator, [delegates], { store, start: () => undefined });
    try {
      const instance = runtime.get(delegator, "a");
      const { id } = await instance.createSession();
      await instance.session(id).submit({ text: "Research", requestId: "m1" });
      const ref = { scope: instance.scope, sessionId: id };
      await runtime.advance(ref);
      const step = runtime.advance(ref);
      await making;
      await instance.session(id).abort();
      await runtime.advance(ref);
      release();
      await step;
      expect((await memory.list(instance.scope)).map((session) => session.id)).toEqual([id]);
      const log = await memory.entries(instance.scope, id, 0);
      expect(log.map(({ entry }) => entry.type).slice(-3)).toEqual(["assistant", "result", "end"]);
      expect((await instance.export()).sessions.map((session) => session.id)).toEqual([id]);
    } finally {
      await runtime.close();
    }
  });

  it("starts a delegate's child session again when its start failed after the task's submission landed", async () => {
    const store = memorySessionStore();
    let parent: string | undefined;
    let refused = false;
    const started: SessionRef[] = [];
    const { runtime } = fauxRuntime(delegator, [delegates], {
      store,
      start: (ref) => {
        started.push(ref);
        if (ref.sessionId === parent || refused) return;
        refused = true;
        throw new Error("The queue is down");
      },
    });
    try {
      const instance = runtime.get(delegator, "a");
      parent = (await instance.createSession()).id;
      await instance.session(parent).submit({ text: "Research", requestId: "m1" });
      const ref = { scope: instance.scope, sessionId: parent };
      await runtime.advance(ref);
      await runtime.advance(ref);
      await expect(runtime.advance(ref)).rejects.toThrow("The queue is down");
      expect(await runtime.advance(ref)).toEqual({ kind: "park" });
      const child = (await store.list(instance.scope)).find(({ doc }) => doc.parent !== undefined)!;
      expect(started.filter(({ sessionId }) => sessionId === child.id)).toHaveLength(2);
    } finally {
      await runtime.close();
    }
  });

  it("stops a call for an abort whose notice's read failed, by reading again", async () => {
    const { promise: entering, resolve: entered } = Promise.withResolvers<void>();
    let stopped = false;
    const slow = defineTool({
      name: "slow",
      description: "Take 2 s unless stopped",
      tier: "read",
      parameters: z.object({}),
      execute: (_args, { signal }) =>
        new Promise<{ text: string }>((resolve, reject) => {
          entered();
          const timer = setTimeout(() => resolve({ text: "done" }), 2_000);
          const stop = () => {
            stopped = true;
            clearTimeout(timer);
            reject(new Error("stopped"));
          };
          signal.addEventListener("abort", stop, { once: true });
        }),
    });
    const agent = defineAgent({ kind: "worker", instructions: "You work.", tools: [slow] });
    const memory = memorySessionStore();
    let abortCommitted = false;
    let failNextRead = false;
    const store: SessionStore = {
      ...memory,
      async read(scope, id) {
        if (failNextRead) {
          failNextRead = false;
          throw new Error("The database blinked");
        }
        return memory.read(scope, id);
      },
      async commit(scope, id, change) {
        const committed = await memory.commit(scope, id, change);
        if (committed && change.doc.abort !== undefined && !abortCommitted) {
          abortCommitted = true;
          failNextRead = true;
        }
        return committed;
      },
    };
    const replies = [fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" })];
    const { runtime } = fauxRuntime(agent, replies, { store });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "Go", requestId: "m1" });
      await entering;
      await session.abort();
      await pollUntil(() => abortCommitted && !failNextRead);
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(stopped).toBe(true);
      expect(events.flatMap((event) => (event.type === "tool:end" ? [event.status] : []))).toEqual(["aborted"]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "aborted", code: "aborted" });
    } finally {
      await runtime.close();
    }
  });

  it("commits nothing of a call that returns after the runtime closed", async () => {
    const { promise: entering, resolve: entered } = Promise.withResolvers<void>();
    const { promise: returning, resolve: returned } = Promise.withResolvers<void>();
    const stubborn = defineTool({
      name: "stubborn",
      description: "Take 50 ms, stopped or not",
      tier: "read",
      parameters: z.object({}),
      execute: async () => {
        entered();
        await new Promise((resolve) => setTimeout(resolve, 50));
        returned();
        return { text: "done" };
      },
    });
    const agent = defineAgent({ kind: "worker", instructions: "You work.", tools: [stubborn] });
    const store = memorySessionStore();
    const replies = [fauxAssistantMessage(fauxToolCall("stubborn", {}, { id: "t-1" }), { stopReason: "toolUse" })];
    const { runtime } = fauxRuntime(agent, replies, { store });
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Go", requestId: "m1" });
    await entering;
    await runtime.close();
    await returning;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const entries = await store.entries(instance.scope, id, 0);
    expect(entries.map(({ entry }) => entry.type)).toEqual(["user", "system", "assistant", "claim"]);
  });
});

describe("a run's maxRunCost on motoko-durable, after a call whose child sessions still spend", () => {
  const look = defineTool({
    name: "look",
    description: "Look a note up",
    tier: "read",
    parameters: z.object({}),
    execute: async () => ({ text: "apples" }),
  });
  const ask = defineDeferredTool({
    name: "ask",
    description: "Ask someone; the answer comes later",
    tier: "read",
    parameters: z.object({}),
    start: async () => undefined,
  });
  const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [research, look, ask] });
  const calls = (...named: [name: string, id: string][]) =>
    fauxAssistantMessage(
      named.map(([name, id]) => fauxToolCall(name, {}, { id })),
      { stopReason: "toolUse" },
    );

  /** Runs the session to the request after its delegate's call, and gives what has the call's child spend 2 more. */
  async function delegated(replies: readonly FauxResponseStep[], maxRunCost?: number) {
    const { runtime, store } = drivenRuntime(agent, [delegates, fauxAssistantMessage("Apples."), ...replies]);
    const instance = runtime.get(agent, "a");
    const created = await instance.createSession(maxRunCost === undefined ? {} : { maxRunCost });
    const session = instance.session(created.id);
    const ref = { scope: instance.scope, sessionId: session.id };
    await session.submit({ text: "Look into it", requestId: "m1" });
    await advanceAll(runtime, ref);
    const child = (await store.list(ref.scope)).find(({ doc }) => doc.parent !== undefined)!;
    await advanceAll(runtime, { scope: ref.scope, sessionId: child.id });
    const spend = async () => {
      const { doc, version } = (await store.read(ref.scope, child.id))!;
      const spent = { total: { ...noUsage(), cost: 2 }, models: {} };
      expect(await store.commit(ref.scope, child.id, { version, doc: { ...doc, spent }, entries: [] })).toBe(true);
    };
    const ends = async () =>
      (await store.entries(ref.scope, ref.sessionId, 0)).flatMap(({ entry }) =>
        entry.type === "result" ? [[modelCallId(entry.toolCallId), entry.status]] : [],
      );
    return { runtime, store, session, ref, spend, ends };
  }

  it("lets a call that waits take its reply, lists the scope once for its round, and holds the next reply", async () => {
    const replies = [calls(["look", "l-1"], ["ask", "q-1"]), calls(["look", "l-2"]), fauxAssistantMessage("Done.")];
    const { runtime, store, session, ref, spend, ends } = await delegated(replies, 1);
    try {
      const list = vi.spyOn(store, "list");
      expect(await advanceAll(runtime, ref)).toMatchObject({ kind: "sleep" });
      expect(list).toHaveBeenCalledTimes(1);
      await spend();
      const defer = (await store.entries(ref.scope, ref.sessionId, 0)).find(({ entry }) => entry.type === "defer");
      const { toolCallId, token } = defer!.entry as DeferEntry;
      expect(await session.reply({ toolCallId, token, text: "Because." })).toEqual({ outcome: "applied" });
      await advanceAll(runtime, ref);
      expect(await ends()).toEqual([
        ["d-1", "ok"],
        ["l-1", "ok"],
        ["q-1", "ok"],
        ["l-2", "error"],
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("holds a reply to a maxRunCost that a configure set while the model wrote it", async () => {
    const configured: FauxResponseStep = async () => {
      await held.session.configure({ maxRunCost: 1 });
      return calls(["look", "l-1"]);
    };
    const held = await delegated([configured, fauxAssistantMessage("Done.")]);
    try {
      await held.spend();
      await advanceAll(held.runtime, held.ref);
      expect(await held.ends()).toEqual([
        ["d-1", "ok"],
        ["l-1", "error"],
      ]);
    } finally {
      await held.runtime.close();
    }
  });
});

describe("the durable runtime's step that checks a call", () => {
  /** A runtime the test advances itself, with a safe tool whose `check` and `execute` tell `ran` of their runs. */
  const keeper = (
    ran: string[],
    { check, ...options }: FauxOptions & { check: (signal: AbortSignal) => Promise<void> },
  ) => {
    const save = defineTool({
      name: "save",
      description: "Save a note",
      tier: "write",
      replay: "safe",
      parameters: z.object({}),
      async check(_args, { signal }) {
        ran.push("check");
        await check(signal);
        return undefined;
      },
      async execute() {
        ran.push("save");
        return { text: "saved" };
      },
    });
    const agent = defineAgent({
      kind: "keeper",
      instructions: "You keep notes.",
      tools: [save],
      policy: { requiresApproval: ["write"] },
    });
    const replies = [
      fauxAssistantMessage(fauxToolCall("save", {}, { id: "s-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Saved."),
    ];
    const { runtime } = fauxRuntime(agent, replies, { ...options, start: () => undefined });
    const begin = async (requiresApproval?: string[]) => {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession(requiresApproval && { requiresApproval });
      await instance.session(id).submit({ text: "Save it", requestId: "m1" });
      return { scope: instance.scope, sessionId: id };
    };
    return { agent, runtime, begin };
  };

  it("runs a safe call that was cut off again without another check", async () => {
    const store = onFirst(memorySessionStore(), "result", processStops);
    const ran: string[] = [];
    const { runtime, begin } = keeper(ran, { check: async () => undefined, store });
    const ref = await begin([]);
    await expect(advanceAll(runtime, ref)).rejects.toThrow("the process stopped");
    await advanceAll(runtime, ref);
    expect(ran).toEqual(["check", "save", "save"]);
    const log = await store.entries(ref.scope, ref.sessionId, 0);
    expect(log.at(-1)?.entry).toMatchObject({ type: "end", reason: "done" });
    await runtime.close();
  });

  it("checks a call once that a compaction asked for meanwhile keeps from parking", async () => {
    const store = memorySessionStore();
    const ran: string[] = [];
    let compact: (() => Promise<void>) | undefined;
    const { agent, runtime, begin } = keeper(ran, {
      async check() {
        await compact?.();
        compact = undefined;
      },
      store,
    });
    const ref = await begin();
    compact = () => runtime.get(agent, "a").session(ref.sessionId).compact();
    expect(await advanceAll(runtime, ref)).toEqual({ kind: "park" });
    const log = (await store.entries(ref.scope, ref.sessionId, 0)).map(({ entry }) => entry.type);
    expect(log.filter((type) => type === "check" || type === "ask")).toEqual(["check", "ask"]);
    expect(ran).toEqual(["check"]);
    await runtime.close();
  });

  it("checks a call once that the runtime's close cut off while autoApprove was asked", async () => {
    const store = memorySessionStore();
    const ran: string[] = [];
    const check = async () => undefined;
    const closing = keeper(ran, {
      check,
      store,
      async autoApprove({ signal }) {
        const closed = abortOf(signal);
        void closing.runtime.close();
        await closed;
        return true;
      },
    });
    const ref = await closing.begin();
    await advanceAll(closing.runtime, ref).catch(() => undefined);
    expect(ran).toEqual(["check"]);

    const { runtime } = keeper(ran, { check, store });
    expect(await advanceAll(runtime, ref)).toEqual({ kind: "park" });
    expect(ran).toEqual(["check"]);
    await runtime.close();
  });

  it("counts the check toward the run's time limit, which stops it", async () => {
    const store = memorySessionStore();
    const ran: string[] = [];
    const { runtime, begin } = keeper(ran, {
      check: () => new Promise((resolve) => setTimeout(resolve, 30)),
      store,
      maxRunMs: () => 500,
    });
    const parked = await begin();
    expect(await advanceAll(runtime, parked)).toEqual({ kind: "park" });
    // A timer may fire a millisecond early.
    expect((await store.read(parked.scope, parked.sessionId))?.doc.worked).toBeGreaterThanOrEqual(29);
    await runtime.close();

    const next = keeper(ran, { check: abortOf, store, maxRunMs: () => 60 });
    const stopped = await next.begin();
    await advanceAll(next.runtime, stopped);
    const log = await store.entries(stopped.scope, stopped.sessionId, 0);
    expect(log.map(({ entry }) => entry.type)).toEqual(["user", "system", "assistant", "result", "end"]);
    expect(log.at(-1)?.entry).toMatchObject({ reason: "error", code: "time_limit" });
    expect(ran).toEqual(["check", "check"]);
    await next.runtime.close();
  });
});

describe("the durable runtime's step that ends a call", () => {
  it("commits what the call changed of the session's state with its result, and reports a stored state its schema refuses", async () => {
    const store = onFirst(memorySessionStore(), "result", processStops);
    const Count = defineState({ name: "count", schema: z.number().max(1), initial: 0 });
    const Flag = defineState({ name: "count", schema: z.boolean(), initial: false });
    const seen: unknown[] = [];
    const parameters = z.object({});
    const count = defineTool({
      name: "count",
      description: "Count one more",
      tier: "read",
      replay: "safe",
      parameters,
      async execute(_args, { state }) {
        seen.push(await state.get(Count));
        state.update(Count, (now) => now + 1);
        return { text: "counted" };
      },
    });
    const flag = defineTool({
      name: "flag",
      description: "Read the flag",
      tier: "read",
      parameters,
      async execute(_args, { state }) {
        seen.push(await state.get(Flag));
        return { text: "read" };
      },
    });
    const agent = defineAgent({ kind: "counter", instructions: "You count.", tools: [count, flag] });
    const replies = [
      fauxAssistantMessage(fauxToolCall("count", {}, { id: "c-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("flag", {}, { id: "f-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ];
    const reports: DurableReport[] = [];
    const { runtime } = fauxRuntime(agent, replies, {
      store,
      start: () => undefined,
      onReport: (report) => reports.push(report),
    });
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Count", requestId: "m1" });
    const ref = { scope: instance.scope, sessionId: id };
    await expect(advanceAll(runtime, ref)).rejects.toThrow("the process stopped");
    expect((await store.read(ref.scope, id))?.doc.state).toBeUndefined();
    await advanceAll(runtime, ref);
    expect(seen).toEqual([0, 0, false]);
    expect((await store.read(ref.scope, id))?.doc.state).toEqual({ count: 1 });
    expect(reports).toEqual([{ ...ref, kind: "state_invalid", state: "count", error: expect.any(String) }]);
    await runtime.close();
  });
});

describe("a call whose run was aborted before its result committed", () => {
  it("changes no state, though no notice of the abort reached it", async () => {
    const Count = defineState({ name: "count", schema: z.number(), initial: 0 });
    const signals: boolean[] = [];
    let abort: () => Promise<unknown> = async () => undefined;
    const count = defineTool({
      name: "count",
      description: "Count one more",
      tier: "read",
      parameters: z.object({}),
      async execute(_args, { state, signal }) {
        state.update(Count, (now) => now + 1);
        await abort();
        signals.push(signal.aborted);
        return { text: "counted" };
      },
    });
    const agent = defineAgent({ kind: "counter", instructions: "You count.", tools: [count] });
    const { runtime, store } = drivenRuntime(agent, [
      fauxAssistantMessage(fauxToolCall("count", {}, { id: "c-1" }), { stopReason: "toolUse" }),
    ]);
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      abort = () => session.abort();
      const { submissionId } = await session.submit({ text: "Count", requestId: "m" });
      const ref = { scope: instance.scope, sessionId: session.id };
      await advanceAll(runtime, ref);
      expect(signals).toEqual([false]);
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect((await store.read(ref.scope, ref.sessionId))?.doc.state).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });
});

/** Resolves once `signal` aborts. */
const abortOf = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));

describe("the work of a run another worker ended after its abort", () => {
  const state = { started: false, stopped: false };
  const work = async (signal: AbortSignal) => {
    state.started = true;
    await abortOf(signal);
    state.stopped = true;
  };
  const base = { name: "work", description: "Work until stopped", tier: "read", parameters: z.object({}) } as const;

  it.each([
    {
      what: "a tool call",
      steps: 1,
      tool: defineTool({ ...base, execute: (_args, { signal }) => work(signal).then(() => ({ text: "stopped" })) }),
    },
    {
      what: "a deferred call's start",
      // The call's reply address commits in a step of its own.
      steps: 2,
      tool: defineDeferredTool({ ...base, start: (_args, { signal }) => work(signal) }),
    },
  ])("stops $what going on, though no notice reached it before the run ended", async ({ tool, steps }) => {
    Object.assign(state, { started: false, stopped: false });
    const agent = defineAgent({ kind: "worker", instructions: "You work.", tools: [tool] });
    const { runtime, deliver } = drivenRuntime(agent, [
      fauxAssistantMessage(fauxToolCall("work", {}, { id: "w-1" }), { stopReason: "toolUse" }),
    ]);
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "Work", requestId: "m" });
      const ref = { scope: instance.scope, sessionId: session.id };
      for (let step = 0; step < steps; step++) await runtime.advance(ref);
      const first = runtime.advance(ref);
      await pollUntil(() => state.started);
      await session.abort();
      await runtime.advance(ref);
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      deliver();
      await first;
      expect(state.stopped).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});

// Each test expects what the durable docs' "Advance and the driver" says under "Calling it again is safe": an unsafe
// call commits a claim, then reads its session once more, right before it runs, a claim with no result after it ends
// the call as `aborted`, a step that stops before the claim claims nothing, and a call whose run was aborted, whose
// session was deleted, or that another worker ended before that read does not run.
describe("an unsafe call's claim", () => {
  const WRITE_FAILED = new Error("The store failed to write");

  /** A live channel that counts its open subscriptions, and drops every notice while `dropping` holds. */
  const counted = () => {
    const channel = memoryLiveChannel();
    let open = 0;
    const state = { dropping: false };
    const live: LiveChannel = {
      publish: (topic, notice) => (state.dropping ? undefined : channel.publish(topic, notice)),
      subscribe: (topic, listener) => {
        open += 1;
        const unsubscribe = channel.subscribe(topic, listener);
        return () => {
          open -= 1;
          return unsubscribe();
        };
      },
    };
    return { live, state, open: () => open };
  };

  /** A runtime whose steps the test takes itself, with an agent whose model calls its unsafe `send` once. */
  const mailer = (store: SessionStore, live: LiveChannel, options: FauxOptions = {}) => {
    const ran: string[] = [];
    const agent = defineAgent({
      kind: "mailer",
      instructions: "You send mail.",
      tools: [
        defineTool({
          name: "send",
          description: "Send a mail",
          tier: "read",
          parameters: z.object({ to: z.string() }),
          async execute({ to }) {
            ran.push(to);
            return { text: `sent to ${to}` };
          },
        }),
      ],
    });
    const replies = [
      fauxAssistantMessage(fauxToolCall("send", { to: "ada" }, { id: "send-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Sent."),
    ];
    const { runtime } = fauxRuntime(agent, replies, { ...options, store, live, start: () => undefined });
    const begin = async () => {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "Mail ada", requestId: "m1" });
      return { session, ref: { scope: instance.scope, sessionId: session.id } };
    };
    return { runtime, ran, begin };
  };

  const logOf = async (store: SessionStore, ref: SessionRef) =>
    (await store.entries(ref.scope, ref.sessionId, 0)).map(({ entry }) => entry);
  const resultsOf = async (store: SessionStore, ref: SessionRef) =>
    (await logOf(store, ref)).flatMap((entry) =>
      entry.type === "result" ? [[modelCallId(entry.toolCallId), entry.status]] : [],
    );
  const claimsOf = async (store: SessionStore, ref: SessionRef) =>
    (await logOf(store, ref)).filter((entry) => entry.type === "claim");

  it("claims nothing and runs nothing for an abort that came before the claim, whose notice is lost", async () => {
    const store = memorySessionStore();
    const { live, state } = counted();
    let abort: (() => Promise<unknown>) | undefined;
    const { runtime, ran, begin } = mailer(
      onFirst(store, "claim", async (commit) => {
        state.dropping = true;
        await abort?.();
        state.dropping = false;
        return commit();
      }),
      live,
    );
    try {
      const { session, ref } = await begin();
      abort = () => session.abort();
      await advanceAll(runtime, ref);
      expect(ran).toEqual([]);
      expect(await claimsOf(store, ref)).toEqual([]);
      expect(await resultsOf(store, ref)).toEqual([["send-1", "aborted"]]);
      expect((await logOf(store, ref)).at(-1)).toMatchObject({ type: "end", reason: "aborted" });
    } finally {
      await runtime.close();
    }
  });

  it.each([
    { stop: "abort", what: "an abort" },
    { stop: "delete", what: "a delete" },
  ] as const)(
    "runs nothing for $what that came while the claim was written, on a channel that lost its notices",
    async ({ stop }) => {
      const store = memorySessionStore();
      const { live, state } = counted();
      let stopping: (() => Promise<unknown>) | undefined;
      const { runtime, ran, begin } = mailer(
        onFirst(store, "claim", async (commit) => {
          const committed = await commit();
          // The channel loses every notice from here on, the claim's own too, which would have the watch read again.
          state.dropping = true;
          await stopping?.();
          return committed;
        }),
        live,
      );
      try {
        const { session, ref } = await begin();
        stopping = stop === "abort" ? () => session.abort() : () => session.delete();
        await advanceAll(runtime, ref);
        expect(ran).toEqual([]);
        if (stop === "abort") {
          expect(await claimsOf(store, ref)).toHaveLength(1);
          expect(await resultsOf(store, ref)).toEqual([["send-1", "aborted"]]);
          expect((await logOf(store, ref)).at(-1)).toMatchObject({ type: "end", reason: "aborted" });
        } else {
          expect(await store.read(ref.scope, ref.sessionId)).toBeUndefined();
        }
      } finally {
        await runtime.close();
      }
    },
  );

  it("runs nothing for a call another worker ended while the claim was written", async () => {
    const store = memorySessionStore();
    const { live } = counted();
    let other: (() => Promise<unknown>) | undefined;
    const { runtime, ran, begin } = mailer(
      onFirst(store, "claim", async (commit) => {
        const committed = await commit();
        // Another worker steps the session at once: it finds the claim with no result, and ends the call.
        await other?.();
        return committed;
      }),
      live,
    );
    try {
      const { ref } = await begin();
      other = () => runtime.advance(ref);
      await advanceAll(runtime, ref);
      expect(ran).toEqual([]);
      expect(await resultsOf(store, ref)).toEqual([["send-1", "aborted"]]);
    } finally {
      await runtime.close();
    }
  });

  it("ends its step with continue and leaves no subscription when another worker claimed the call first", async () => {
    const store = memorySessionStore();
    const { live, open } = counted();
    const { runtime, ran, begin } = mailer(
      onFirst(store, "claim", async (commit) => {
        await commit();
        return commit();
      }),
      live,
    );
    try {
      const { ref } = await begin();
      await advanceAll(runtime, ref);
      // The other worker never ran the call, so the next step ends it as cut off after it started.
      expect(ran).toEqual([]);
      expect(await claimsOf(store, ref)).toHaveLength(1);
      expect(await resultsOf(store, ref)).toEqual([["send-1", "aborted"]]);
      expect(open()).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("throws its step for a claim that failed before it was written, and runs the call once when the step is called again", async () => {
    const store = memorySessionStore();
    const { live, open } = counted();
    const { runtime, ran, begin } = mailer(
      onFirst(store, "claim", async () => {
        throw WRITE_FAILED;
      }),
      live,
    );
    try {
      const { ref } = await begin();
      await expect(advanceAll(runtime, ref)).rejects.toBe(WRITE_FAILED);
      expect(ran).toEqual([]);
      expect(await claimsOf(store, ref)).toEqual([]);
      expect(await resultsOf(store, ref)).toEqual([]);
      expect(open()).toBe(0);
      await advanceAll(runtime, ref);
      expect(ran).toEqual(["ada"]);
      expect(await resultsOf(store, ref)).toEqual([["send-1", "ok"]]);
    } finally {
      await runtime.close();
    }
  });

  it("ends a call whose claim was written before its commit failed as aborted, without running it", async () => {
    const store = memorySessionStore();
    const { live } = counted();
    const { runtime, ran, begin } = mailer(
      onFirst(store, "claim", async (commit) => {
        await commit();
        throw WRITE_FAILED;
      }),
      live,
    );
    try {
      const { ref } = await begin();
      await expect(advanceAll(runtime, ref)).rejects.toBe(WRITE_FAILED);
      await advanceAll(runtime, ref);
      expect(ran).toEqual([]);
      expect(await resultsOf(store, ref)).toEqual([["send-1", "aborted"]]);
    } finally {
      await runtime.close();
    }
  });

  it("claims nothing once the runtime closed while the claim read the session", async () => {
    const store = memorySessionStore();
    const { live, open } = counted();
    // The claim's first commit loses to a commit that came first, so the claim reads the session again, after the
    // close.
    const { runtime, ran, begin } = mailer(
      onFirst(store, "claim", async () => {
        void runtime.close();
        return false;
      }),
      live,
    );
    const { ref } = await begin();
    await expect(advanceAll(runtime, ref)).rejects.toBeInstanceOf(InstanceClosedError);
    expect(ran).toEqual([]);
    expect(await claimsOf(store, ref)).toEqual([]);
    expect(open()).toBe(0);
  });

  it("spends none of the run's time limit on a claim slow to commit", async () => {
    const store = memorySessionStore();
    const { live } = counted();
    const { runtime, ran, begin } = mailer(
      onFirst(store, "claim", async (commit) => {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return commit();
      }),
      live,
      { maxRunMs: () => 100 },
    );
    try {
      const { ref } = await begin();
      await advanceAll(runtime, ref);
      expect(ran).toEqual(["ada"]);
      expect(await resultsOf(store, ref)).toEqual([["send-1", "ok"]]);
      expect((await logOf(store, ref)).at(-1)).toMatchObject({ type: "end", reason: "done" });
    } finally {
      await runtime.close();
    }
  });
});
