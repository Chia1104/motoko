import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDeferredTool, defineDelegate, defineTool } from "@chia1104/motoko-core";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { DurableReport, SessionRef, SessionStore } from "../src/index.ts";

import { drivenRuntime, read, runEnds, withAsker, pollUntil } from "./helpers.ts";

describe("the durable runtime's tool calls", () => {
  it("ends an unsafe call cut off after it started as aborted, without running it again", async () => {
    const ran: string[] = [];
    const agent = defineAgent({
      kind: "unsafe",
      instructions: "You send mail.",
      tools: [
        defineTool({
          name: "send",
          description: "Send a mail",
          tier: "write",
          parameters: z.object({ to: z.string() }),
          async execute({ to }) {
            ran.push(to);
            return { text: `sent to ${to}` };
          },
        }),
      ],
    });
    const faux = fauxProvider();
    const sent: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("send", { to: "ada" }, { id: "send-1" }), { stopReason: "toolUse" }),
      (context) => {
        sent.push(JSON.stringify(context.messages.at(-1)));
        return fauxAssistantMessage("I could not tell whether it went.");
      },
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const memory = memorySessionStore();
    let crashedAfterClaim = false;
    const store: SessionStore = {
      ...memory,
      async commit(scope, id, change) {
        const committed = await memory.commit(scope, id, change);
        if (committed && !crashedAfterClaim && change.entries.some(({ entry }) => entry.type === "claim")) {
          crashedAfterClaim = true;
          throw new Error("the process stopped");
        }
        return committed;
      },
    };
    const runtime = createDurableRuntime({
      agents: [agent],
      store,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession();
      await instance.session(id).submit({ text: "Mail ada", requestId: "m1" });
      const events: MotokoEvent[] = [];
      for await (const { event } of instance.session(id).events()) {
        events.push(event);
        if (event.type === "run:end") break;
      }
      expect(crashedAfterClaim).toBe(true);
      expect(ran).toEqual([]);
      expect(events.find((event) => event.type === "tool:end")).toMatchObject({ status: "aborted" });
      expect(sent[0]).toContain("may or may not have taken effect");
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "done" });
    } finally {
      await runtime.close();
    }
  });

  it("starts a deferred call's work again with the same address after a crash before the call waits", async () => {
    const memory = memorySessionStore();
    let cut = false;
    const store: SessionStore = {
      ...memory,
      async commit(scope, id, change) {
        if (!cut && change.entries.some(({ entry }) => entry.type === "wait")) {
          cut = true;
          throw new Error("the process stopped");
        }
        return memory.commit(scope, id, change);
      },
    };
    await withAsker({ store }, async ({ session, started, events }) => {
      await session.submit({ text: "Ask Bob why", requestId: "m1" });
      await events((read) => read.at(-1)?.type === "reply:wait");
      expect(cut).toBe(true);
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
    await withAsker({ cancel, onReport: (report) => reports.push(report) }, async ({ session, events }) => {
      await session.submit({ text: "Ask Bob why", requestId: "m1" });
      await events((read) => read.at(-1)?.type === "reply:wait");
      await session.abort();
      const read = await events((all) => all.at(-1)?.type === "run:end");
      expect(read.at(-1)).toMatchObject({ reason: "aborted" });
      expect(reports).toEqual([
        expect.objectContaining({ kind: "cancel_failed", toolCallId: "q-1", error: new Error("Bob cannot be told.") }),
      ]);
    });
  });

  it("makes one child session for a delegate's call, and submits its task once, when two workers take each step at once", async () => {
    const researcher = defineAgent({ kind: "researcher", instructions: "You research.", tools: [] });
    const research = defineDelegate({ name: "research", description: "Research", tier: "read", agent: researcher });
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [research] });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("research", { task: "Look" }, { id: "d-1" }), { stopReason: "toolUse" }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const store = memorySessionStore();
    const started: SessionRef[] = [];
    const runtime = createDurableRuntime({
      agents: [agent],
      store,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
      start: (ref) => void started.push(ref),
    });
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession();
      await instance.session(id).submit({ text: "Research", requestId: "m1" });
      const ref = { scope: instance.scope, sessionId: id };
      await runtime.advance(ref);
      await Promise.all([runtime.advance(ref), runtime.advance(ref)]);
      await Promise.all([runtime.advance(ref), runtime.advance(ref)]);
      const children = (await store.list(instance.scope)).filter(({ doc }) => doc.parent !== undefined);
      expect(children.map(({ doc }) => [doc.agent, doc.parent])).toEqual([
        ["researcher", { sessionId: id, toolCallId: "d-1" }],
      ]);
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

  it("starts a delegate's child session again when its start failed after the task's submission landed", async () => {
    const researcher = defineAgent({ kind: "researcher", instructions: "You research.", tools: [] });
    const research = defineDelegate({ name: "research", description: "Research", tier: "read", agent: researcher });
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [research] });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("research", { task: "Look" }, { id: "d-1" }), { stopReason: "toolUse" }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const store = memorySessionStore();
    let parent: string | undefined;
    let refused = false;
    const started: SessionRef[] = [];
    const runtime = createDurableRuntime({
      agents: [agent],
      store,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
      start: (ref) => {
        started.push(ref);
        if (ref.sessionId === parent || refused) return;
        refused = true;
        throw new Error("The queue is down");
      },
    });
    try {
      const instance = runtime.get(agent, "a");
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
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" })]);
    const models = createModels();
    models.setProvider(faux.provider);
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
    const runtime = createDurableRuntime({
      agents: [agent],
      store,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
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

  it("stops a call whose step the runtime's close reached before the call started", async () => {
    const ran: string[] = [];
    const wait = defineTool({
      name: "wait",
      description: "Wait until stopped",
      tier: "read",
      parameters: z.object({}),
      execute: async (_args, { signal }) => {
        ran.push("wait");
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        throw new Error("stopped");
      },
    });
    const { promise: claimed, resolve: claiming } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const store = memorySessionStore();
    const held: SessionStore = {
      ...store,
      commit: async (scope, id, change) => {
        if (change.entries.some(({ entry }) => entry.type === "claim")) {
          claiming();
          await released;
        }
        return store.commit(scope, id, change);
      },
    };
    const agent = defineAgent({ kind: "worker", instructions: "You work.", tools: [wait] });
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w-1" }), { stopReason: "toolUse" })]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = createDurableRuntime({
      agents: [agent],
      store: held,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Go", requestId: "m1" });
    await claimed;
    const closing = runtime.close();
    release();
    await closing;
    expect(ran).toEqual([]);
  });

  it("commits nothing of a call that returns after the runtime closed, so the next worker takes it up again", async () => {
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
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("stubborn", {}, { id: "t-1" }), { stopReason: "toolUse" })]);
    const models = createModels();
    models.setProvider(faux.provider);
    const store = memorySessionStore();
    const runtime = createDurableRuntime({
      agents: [agent],
      store,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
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

/** Resolves once `signal` aborts. */
const abortOf = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));

describe("the work of a run another worker ended after its abort", () => {
  it("stops a tool call going on, though no notice reached it before the run ended", async () => {
    const state = { started: false, stopped: false };
    const wait = defineTool({
      name: "wait",
      description: "Wait until stopped",
      tier: "read",
      parameters: z.object({}),
      execute: async (_args, { signal }) => {
        state.started = true;
        await abortOf(signal);
        state.stopped = true;
        return { text: "stopped" };
      },
    });
    const agent = defineAgent({ kind: "waiter", instructions: "You wait.", tools: [wait] });
    const { runtime, deliver } = drivenRuntime(agent, [
      fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w-1" }), { stopReason: "toolUse" }),
    ]);
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "Wait", requestId: "m" });
      const ref = { scope: instance.scope, sessionId: session.id };
      await runtime.advance(ref);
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

  it("stops a deferred call's start going on, though no notice reached it before the run ended", async () => {
    const state = { started: false, stopped: false };
    const ask = defineDeferredTool({
      name: "ask",
      description: "Ask someone; the answer comes later",
      tier: "read",
      parameters: z.object({}),
      async start(_args, { signal }) {
        state.started = true;
        await abortOf(signal);
        state.stopped = true;
      },
    });
    const agent = defineAgent({ kind: "asker", instructions: "You ask others.", tools: [ask] });
    const { runtime, deliver } = drivenRuntime(agent, [
      fauxAssistantMessage(fauxToolCall("ask", {}, { id: "q-1" }), { stopReason: "toolUse" }),
    ]);
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "Ask", requestId: "m" });
      const ref = { scope: instance.scope, sessionId: session.id };
      await runtime.advance(ref);
      await runtime.advance(ref);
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
