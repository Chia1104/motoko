import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

import {
  defineAgent,
  defineDeferredTool,
  defineDelegate,
  defineTool,
  InstanceClosedError,
  InvalidRequestError,
  SessionNotFoundError,
} from "@chia1104/motoko-core";
import type { DeferredContext, DeliverReply, OutgoingReply, PortsResolver } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, ReplyAddress } from "@chia1104/motoko-wire";

import { KEEP_RECENT_TOKENS } from "../src/compaction.ts";
import { createDurableRuntime, memoryLiveChannel, memorySessionStore } from "../src/index.ts";
import type {
  DurableReport,
  DurableRuntime,
  DurableRuntimeOptions,
  LiveChannel,
  LoggedEntry,
  SessionDoc,
  DurableUsage,
  SessionRef,
  SessionStore,
} from "../src/index.ts";

describe("the durable runtime", () => {
  it("ends a run as aborted when the abort lands while the model's answer commits", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("Hello there.")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const memory = memorySessionStore();
    let release: (() => void) | undefined;
    let reached!: () => void;
    const atEnd = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const store: SessionStore = {
      ...memory,
      async commit(scope, id, change) {
        if (release === undefined && change.entries.some(({ entry }) => entry.type === "end")) {
          await new Promise<void>((resolve) => {
            release = resolve;
            reached();
          });
        }
        return memory.commit(scope, id, change);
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
      await session.submit({ text: "Hi", requestId: "m1" });
      await atEnd;
      await session.abort();
      release!();
      const events: MotokoEvent[] = [];
      for await (const { event } of session.events()) {
        events.push(event);
        if (event.type === "run:end") break;
      }
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "aborted", code: "aborted" });
    } finally {
      await runtime.close();
    }
  });

  it("shows a reader who comes during a later run's retry that it waits, as a reader there all along sees", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage("Hello there."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
      retry: { baseDelayMs: 60 * 60_000 },
    });
    const readUntilRetry = async (session: { events(): AsyncIterable<{ event: MotokoEvent }> }) => {
      const events: MotokoEvent[] = [];
      for await (const { event } of session.events()) {
        events.push(event);
        const asked = events.some((seen) => seen.type === "user" && seen.text === "Again");
        if (asked && events.some((seen) => seen.type === "retry:wait")) return events;
      }
      return events;
    };
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const along = readUntilRetry(session);
      await session.submit({ text: "Hi", requestId: "m1" });
      for await (const { event } of session.events()) if (event.type === "run:end") break;
      await session.submit({ text: "Again", requestId: "m2" });
      const live = foldEvents(await along);
      expect(live.retrying?.error).toContain("503");
      expect(foldEvents(await readUntilRetry(session)).retrying).toEqual(live.retrying);
    } finally {
      await runtime.close();
    }
  });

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

  it("shows a compaction's start, then its summary, then its end", async () => {
    await withNotes([noted, noted, fauxAssistantMessage("SUMMARY: a note.")], {}, async ({ session }) => {
      const reading = read(session, (events) => events.at(-1)?.type === "compaction:end");
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await read(session, runEnds(2)).done;
      await session.compact();
      await reading.done;
      expect(compactionOf(reading.events)).toEqual([
        { type: "compaction:start", reason: "manual" },
        expect.objectContaining({ type: "session:compacted", summary: "SUMMARY: a note." }),
        { type: "compaction:end" },
      ]);
    });
  });

  it("reports each model request's usage, a failed request's and a compaction's summary's too", async () => {
    const usages: DurableUsage[] = [];
    const unavailable = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
    const replies = [unavailable, noted, noted, fauxAssistantMessage("SUMMARY: a note.")];
    const options = { retry: { baseDelayMs: 1 }, onUsage: (usage: DurableUsage) => void usages.push(usage) };
    await withNotes(replies, options, async ({ session }) => {
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      const { events, done } = read(session, runEnds(2));
      await done;
      await session.compact();
      await read(session, (read) => read.at(-1)?.type === "compaction:end").done;
      expect(usages.map(({ scope, sessionId, purpose, model }) => [scope, sessionId, purpose, model.modelId])).toEqual(
        ["reply", "reply", "reply", "compaction"].map((purpose) => [
          { kind: "notes", name: "a" },
          session.id,
          purpose,
          "notes",
        ]),
      );
      const shown = events.flatMap((event) => (event.type === "assistant:end" ? [event.usage] : []));
      const answeredRequests = usages.slice(1, 3);
      expect(answeredRequests.map(({ usage }) => usage)).toEqual(shown);
    });
  });

  it("reports an onUsage that throws as usage_failed, and the run goes on", async () => {
    const reports: DurableReport[] = [];
    const broken = new Error("The meter is down");
    const options = {
      onUsage: () => {
        throw broken;
      },
      onReport: (report: DurableReport) => void reports.push(report),
    };
    await withNotes([fauxAssistantMessage("Noted.")], options, async ({ session }) => {
      await session.submit({ text: "Note apples", requestId: "m1" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "done" });
      expect(reports).toEqual([
        { scope: { kind: "notes", name: "a" }, sessionId: session.id, kind: "usage_failed", error: broken },
      ]);
    });
  });

  it("runs a compaction asked for while a retry sleeps, without waiting the sleep out", async () => {
    const unavailable = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
    const replies = [noted, unavailable, fauxAssistantMessage("SUMMARY: the first note.")];
    await withNotes(replies, { retry: { baseDelayMs: 60 * 60_000 } }, async ({ session }) => {
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await read(session, runEnds(1)).done;
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await read(session, (events) => events.at(-1)?.type === "retry:wait").done;
      await session.compact();
      const reading = read(session, (events) => events.at(-1)?.type === "session:compacted");
      await reading.done;
      expect(reading.events.at(-1)).toMatchObject({ summary: "SUMMARY: the first note." });
    });
  });

  it("compacts before a request whose context nears the model's window", async () => {
    await withNotes(
      [noted, fauxAssistantMessage("SUMMARY: the first note."), noted],
      { contextWindow: 50_000 },
      async (notes) => {
        const reading = read(notes.session, runEnds(2));
        await notes.session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
        await read(notes.session, runEnds(1)).done;
        await notes.session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
        await reading.done;
        expect(compactionOf(reading.events)).toEqual([
          { type: "compaction:start", reason: "threshold" },
          expect.objectContaining({ type: "session:compacted", summary: "SUMMARY: the first note." }),
          { type: "compaction:end" },
        ]);
        expect(reading.events.at(-1)).toEqual({ type: "run:end", reason: "done" });
        expect(notes.requests).toHaveLength(3);
        expect(notes.requests[2]).toContain("SUMMARY: the first note.");
        expect(notes.requests[2]).toContain("SECOND-NOTE");
        expect(notes.requests[2]).not.toContain("FIRST-NOTE");
      },
    );
  });

  it("ends the run when the compaction before its request fails", async () => {
    const refused = fauxAssistantMessage("", { stopReason: "error", errorMessage: "The summary was refused" });
    await withNotes([noted, refused], { contextWindow: 50_000 }, async (notes) => {
      await notes.session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await read(notes.session, runEnds(1)).done;
      await notes.session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      const { events, done } = read(notes.session, runEnds(2));
      await done;
      expect(events.at(-1)).toEqual({
        type: "run:end",
        reason: "error",
        code: "model_error",
        error: "Compaction failed: Summarization failed: The summary was refused",
      });
      expect(notes.requests).toHaveLength(2);
    });
  });

  it("stops a summary request when the run it holds up is aborted, and ends both", async () => {
    const summary = hangingUntilAborted();
    await withNotes([noted, summary.reply], { contextWindow: 50_000 }, async ({ session }) => {
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await read(session, runEnds(1)).done;
      const reading = read(session, (events) => runEnds(2)(events) && events.at(-1)?.type === "compaction:end");
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await summary.requested;
      await session.abort();
      await reading.done;
      expect(reading.events.findLast((event) => event.type === "run:end")).toEqual({
        type: "run:end",
        reason: "aborted",
        code: "aborted",
      });
      expect(compactionOf(reading.events)).toEqual([
        { type: "compaction:start", reason: "threshold" },
        { type: "compaction:end" },
      ]);
    });
  });

  it("closes the runtime without waiting for a summary request", async () => {
    const summary = hangingUntilAborted();
    await withNotes([noted, noted, summary.reply], {}, async ({ session }) => {
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await read(session, runEnds(2)).done;
      await session.compact();
      await summary.requested;
    });
  });

  it("compacts once after a request overflows the model's window, then sends it again", async () => {
    await withNotes([noted, overflowed, fauxAssistantMessage("SUMMARY: the first note."), noted], {}, async (notes) => {
      const reading = read(notes.session, runEnds(2));
      await notes.session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await read(notes.session, runEnds(1)).done;
      await notes.session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await reading.done;
      expect(compactionOf(reading.events)[0]).toEqual({ type: "compaction:start", reason: "overflow" });
      expect(reading.events.at(-1)).toEqual({ type: "run:end", reason: "done" });
      expect(notes.requests).toHaveLength(4);
      expect(notes.requests[3]).toContain("SUMMARY: the first note.");
      expect(notes.requests[3]).not.toContain("FIRST-NOTE");
    });
  });

  it("reads a step's entries from the first one the newest compaction kept, not from the log's start", async () => {
    const store = memorySessionStore();
    const reads: LoggedEntry[][] = [];
    let counting = false;
    const counted: SessionStore = {
      ...store,
      entries: async (scope, id, after) => {
        const entries = await store.entries(scope, id, after);
        if (counting) reads.push(entries);
        return entries;
      },
    };
    const replies = [noted, noted, fauxAssistantMessage("SUMMARY: two notes."), noted];
    await withNotes(replies, { store: counted }, async ({ session }) => {
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await read(session, runEnds(2)).done;
      await session.compact();
      await read(session, (events) => events.at(-1)?.type === "compaction:end").done;
      const scope = { kind: "notes", name: "a" };
      const compacted = (await store.read(scope, session.id))!.doc;
      counting = true;
      await session.submit({ text: "Which notes?", requestId: "m3" });
      await pollUntil(async () => {
        const { doc } = (await store.read(scope, session.id))!;
        return doc.head > compacted.head && !doc.active;
      });
      counting = false;
      expect(compacted.context).toBeGreaterThan(1);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.flat().filter(({ seq }) => seq < compacted.context!)).toEqual([]);
    });
  });

  it("delivers an ask's answer after a compaction kept nothing of the run that answered it", async () => {
    const deliveries: OutgoingReply[] = [];
    let reachable = false;
    const deliverReply: DeliverReply = async (reply) => {
      deliveries.push(reply);
      if (!reachable) throw new Error("Alice's home cannot be reached");
    };
    const replies = [fauxAssistantMessage("Because."), noted, noted, fauxAssistantMessage("SUMMARY: two notes.")];
    await withAsked({ deliverReply, replies }, async ({ session, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m2" });
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m3" });
      await read(session, runEnds(3)).done;
      await session.compact();
      await read(session, (events) => events.at(-1)?.type === "compaction:end").done;
      reachable = true;
      await pollUntil(async () => (await pending()) === undefined);
      expect(deliveries.at(-1)).toEqual({ to: ALICE, text: "Because.", isError: false });
    });
  });

  it("ends a wait at its signal while it still reads the store, and reads nothing more", async () => {
    const store = memorySessionStore();
    let holding = false;
    let readsAfter = 0;
    let reading!: () => void;
    const read = new Promise<void>((resolve) => {
      reading = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: SessionStore = {
      ...store,
      read: async (scope, id) => {
        if (holding) {
          reading();
          await released;
        }
        return store.read(scope, id);
      },
      entries: async (scope, id, after) => {
        if (holding) readsAfter += 1;
        return store.entries(scope, id, after);
      },
    };
    await withNotes([noted], { store: slow }, async ({ session }) => {
      const { submissionId } = await session.submit({ text: "Note apples", requestId: "m1" });
      expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Noted." });
      holding = true;
      const controller = new AbortController();
      const waiting = session.wait(submissionId, { signal: controller.signal });
      await read;
      const reason = new Error("No longer needed");
      controller.abort(reason);
      release();
      await expect(waiting).rejects.toBe(reason);
      await new Promise((resolve) => setImmediate(resolve));
      expect(readsAfter).toBe(0);
    });
  });

  it("rejects a wait with SessionNotFoundError for a session deleted while the wait read its entries", async () => {
    const store = memorySessionStore();
    let holding = false;
    let entering!: () => void;
    const entered = new Promise<void>((resolve) => {
      entering = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held: SessionStore = {
      ...store,
      entries: async (scope, id, after) => {
        if (holding) {
          holding = false;
          entering();
          await released;
        }
        return store.entries(scope, id, after);
      },
    };
    const replies = [
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "remove-1" }), { stopReason: "toolUse" }),
    ];
    await withAsked({ replies, store: held }, async ({ session }) => {
      const { submissionId } = await session.submit({ text: "Remove a", requestId: "m1" });
      await read(session, (events) => events.some((event) => event.type === "approval:request")).done;
      holding = true;
      const waiting = session.wait(submissionId).then(
        (outcome) => outcome,
        (error: unknown) => error,
      );
      await entered;
      await session.delete();
      release();
      expect(await waiting).toBeInstanceOf(SessionNotFoundError);
    });
  });

  it("rejects a wait with InstanceClosedError as soon as the runtime closes, while the wait still reads the store", async () => {
    const store = memorySessionStore();
    let holding = false;
    let entering!: () => void;
    const entered = new Promise<void>((resolve) => {
      entering = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held: SessionStore = {
      ...store,
      read: async (scope, id) => {
        if (holding) {
          holding = false;
          entering();
          await released;
        }
        return store.read(scope, id);
      },
    };
    const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
    const faux = fauxProvider();
    faux.setResponses([noted]);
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
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "Note apples", requestId: "m1" });
    expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Noted." });
    holding = true;
    const waiting = session.wait(submissionId).then(
      (outcome) => outcome,
      (error: unknown) => error,
    );
    await entered;
    await runtime.close();
    expect(await waiting).toBeInstanceOf(InstanceClosedError);
    release();
  });

  it.each(["the runtime closes", "the caller aborts it"] as const)(
    "reads nothing more for a wait when %s in the turn the wait's read came back",
    async (end) => {
      const store = memorySessionStore();
      let holding = false;
      let counting = false;
      let entriesAfter = 0;
      let reading!: () => void;
      const read = new Promise<void>((resolve) => {
        reading = resolve;
      });
      let comeBack!: () => void;
      const held: SessionStore = {
        ...store,
        // Comes back the moment `comeBack` is called, so the wait goes on at the next microtask.
        read: (scope, id) => {
          if (!holding) return store.read(scope, id);
          holding = false;
          return new Promise((resolve) => {
            void store.read(scope, id).then((stored) => {
              comeBack = () => resolve(stored);
              reading();
            });
          });
        },
        entries: async (scope, id, after) => {
          if (counting) entriesAfter += 1;
          return store.entries(scope, id, after);
        },
      };
      const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
      const faux = fauxProvider();
      faux.setResponses([noted]);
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
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "Note apples", requestId: "m1" });
      expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Noted." });
      holding = true;
      const controller = new AbortController();
      const reason = new Error("No longer needed");
      const waiting = session.wait(submissionId, { signal: controller.signal }).then(
        (outcome) => outcome,
        (error: unknown) => error,
      );
      await read;
      counting = true;
      comeBack();
      const closes = end === "the runtime closes";
      const closing = closes ? runtime.close() : undefined;
      if (!closes) controller.abort(reason);
      const outcome = await waiting;
      if (closes) expect(outcome).toBeInstanceOf(InstanceClosedError);
      else expect(outcome).toBe(reason);
      await new Promise((resolve) => setImmediate(resolve));
      expect(entriesAfter).toBe(0);
      await (closing ?? runtime.close());
    },
  );

  it("reads the session again in time when the live channel lost the notice a wait waits for", async () => {
    const live = memoryLiveChannel();
    let deaf = false;
    const lossy: LiveChannel = {
      publish: (topic, notice) => (deaf && notice.type === "changed" ? undefined : live.publish(topic, notice)),
      subscribe: (topic, listener) => live.subscribe(topic, listener),
    };
    const remove = defineTool({
      name: "remove",
      description: "Delete a note",
      tier: "write",
      parameters: z.object({ key: z.string() }),
      execute: async ({ key }) => ({ text: `deleted ${key}` }),
    });
    const agent = defineAgent({
      kind: "notes",
      instructions: "You take notes.",
      tools: [remove],
      policy: { requiresApproval: ["write"] },
    });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-1" }), { stopReason: "toolUse" }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      live: lossy,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "Remove a", requestId: "m1" });
      await read(session, (events) => events.some((event) => event.type === "approval:request")).done;
      const queued = await session.submit({ text: "Later", requestId: "m2" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const waiting = session.wait(queued.submissionId);
      await vi.advanceTimersByTimeAsync(0);
      deaf = true;
      await session.withdraw(queued.submissionId);
      await vi.advanceTimersByTimeAsync(10_000);
      const settled = await Promise.race([waiting, new Promise((resolve) => setImmediate(resolve, "still waiting"))]);
      expect(settled).toEqual({ status: "unanswered", reason: "withdrawn" });
    } finally {
      vi.useRealTimers();
      await runtime.close();
    }
  });

  it("reads a wait's entries from the one its input became, not from the log's start", async () => {
    const store = memorySessionStore();
    const reads: LoggedEntry[][] = [];
    let counting = false;
    const counted: SessionStore = {
      ...store,
      entries: async (scope, id, after) => {
        const entries = await store.entries(scope, id, after);
        if (counting) reads.push(entries);
        return entries;
      },
    };
    await withNotes([noted, noted, noted], { store: counted }, async ({ session }) => {
      await session.submit({ text: "Note apples", requestId: "m1" });
      await session.submit({ text: "Note pears", requestId: "m2" });
      const third = await session.submit({ text: "Note plums", requestId: "m3" });
      await read(session, runEnds(3)).done;
      const { doc } = (await store.read({ kind: "notes", name: "a" }, session.id))!;
      const placed = Object.values(doc.submissions).find((known) => known.submissionId === third.submissionId)?.placed;
      counting = true;
      expect(await session.wait(third.submissionId)).toEqual({ status: "answered", text: "Noted." });
      counting = false;
      expect(placed).toBeGreaterThan(1);
      expect(reads.flat().filter(({ seq }) => seq < placed!)).toEqual([]);
    });
  });

  it("keeps a failed delivery's answer, so the next run reads no further back than its model request needs", async () => {
    const store = memorySessionStore();
    const reads: LoggedEntry[][] = [];
    let counting = false;
    const counted: SessionStore = {
      ...store,
      entries: async (scope, id, after) => {
        const entries = await store.entries(scope, id, after);
        if (counting) reads.push(entries);
        return entries;
      },
    };
    const deliverReply: DeliverReply = async () => {
      throw new Error("Alice's home cannot be reached");
    };
    const replies = [
      fauxAssistantMessage("Because."),
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "remove-1" }), { stopReason: "toolUse" }),
    ];
    await withAsked({ deliverReply, replies, store: counted }, async ({ session, pending }) => {
      const scope = { kind: "answers", name: "bob" };
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(async () => (await pending())?.[0]?.failed !== undefined);
      expect((await pending())?.[0]?.answer).toEqual({ text: "Because.", isError: false });
      const start = (await store.read(scope, session.id))!.doc.head + 1;
      counting = true;
      await session.submit({ text: "Remove a", requestId: "m2" });
      await pollUntil(async () =>
        (await store.entries(scope, session.id, 0)).some(({ entry }) => entry.type === "ask"),
      );
      counting = false;
      const reachingBack = reads.filter((read) => read.length > 0 && read[0]!.seq < start);
      expect(reachingBack).toHaveLength(1);
    });
  });

  it("starts a run at once while an ask's answer waits to be delivered again", async () => {
    let deliveries = 0;
    const deliverReply: DeliverReply = async () => {
      deliveries += 1;
      throw new Error("Alice's home cannot be reached");
    };
    const replies = [fauxAssistantMessage("Because."), fauxAssistantMessage("Hello.")];
    await withAsked({ deliverReply, replies }, async ({ session, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(async () => (await pending())?.[0]?.failed !== undefined);
      const reading = read(session, runEnds(2));
      await session.submit({ text: "Hi", requestId: "m2" });
      await reading.done;
      expect(reading.events.at(-1)).toEqual({ type: "run:end", reason: "done" });
      expect(deliveries).toBe(1);
    });
  });

  it("delivers an ask's answer again after a failed delivery, a second later, and reports the failure", async () => {
    const deliveries: { reply: OutgoingReply; at: number }[] = [];
    let failures = 1;
    const deliverReply: DeliverReply = async (reply) => {
      deliveries.push({ reply, at: Date.now() });
      if (failures-- > 0) throw new Error("Alice's home cannot be reached");
    };
    await withAsked({ deliverReply }, async ({ session, reports, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(() => deliveries.length === 2);
      expect(deliveries[1]!.at - deliveries[0]!.at).toBeGreaterThanOrEqual(1_000);
      expect(deliveries.map(({ reply }) => reply)).toEqual([
        { to: ALICE, text: "Because.", isError: false },
        { to: ALICE, text: "Because.", isError: false },
      ]);
      const { token: _token, ...to } = ALICE;
      expect(reports).toEqual([
        {
          scope: { kind: "answers", name: "bob" },
          sessionId: session.id,
          kind: "reply_failed",
          requestId: "r-1",
          to,
          attempt: 1,
          gaveUp: false,
          error: new Error("Alice's home cannot be reached"),
        },
      ]);
      await pollUntil(async () => (await pending()) === undefined);
    });
  });

  it("gives up delivering an ask's answer a day after its first try, with a last report", async () => {
    let skew = 0;
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    let calls = 0;
    const deliverReply: DeliverReply = async () => {
      if (++calls === 2) skew = 24 * 60 * 60_000;
      throw new Error("Alice's home cannot be reached");
    };
    try {
      await withAsked({ deliverReply }, async ({ session, reports, pending }) => {
        await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
        await pollUntil(() => reports.length === 2);
        expect(reports.map((report) => report.kind === "reply_failed" && [report.attempt, report.gaveUp])).toEqual([
          [1, false],
          [2, true],
        ]);
        expect(await pending()).toBeUndefined();
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("delivers an ask's answer again when it is due while the next run waits for an approval", async () => {
    const deliveries: number[] = [];
    const deliverReply: DeliverReply = async () => {
      deliveries.push(Date.now());
      if (deliveries.length === 1) throw new Error("Alice's home cannot be reached");
    };
    const replies = [
      fauxAssistantMessage("Because."),
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "remove-1" }), { stopReason: "toolUse" }),
    ];
    await withAsked({ deliverReply, replies }, async ({ session, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await session.submit({ text: "Remove a", requestId: "m2" });
      await read(session, (events) => events.some((event) => event.type === "approval:request")).done;
      await pollUntil(async () => (await pending()) === undefined);
      expect(deliveries).toHaveLength(2);
    });
  });

  it("delivers an error to an ask that waits behind a failed run once an abort drops it", async () => {
    const deliveries: OutgoingReply[] = [];
    const deliverReply: DeliverReply = async (reply) => {
      deliveries.push(reply);
    };
    let fail!: () => void;
    const failing = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const refused = fauxAssistantMessage("", { stopReason: "error", errorMessage: "The request was refused" });
    await withAsked({ deliverReply, replies: [async () => (await failing, refused)] }, async ({ session, pending }) => {
      await session.submit({ text: "Hi", requestId: "m1" });
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      fail();
      await read(session, runEnds(1)).done;
      expect(deliveries).toEqual([]);
      await session.abort();
      await pollUntil(async () => (await pending()) === undefined);
      expect(deliveries).toEqual([{ to: ALICE, text: "The asked agent never answered.", isError: true }]);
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
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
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

  it("refuses an agent whose tool takes options of another runtime", () => {
    const count = defineTool({
      name: "count_notes",
      description: "Count the notes",
      tier: "read",
      parameters: z.object({}),
      execute: async () => ({ text: "3" }),
    });
    const notes = defineAgent({ kind: "notes", instructions: "You keep notes.", tools: [{ ...count, runtime: "pi" }] });
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    expect(() =>
      createDurableRuntime({
        agents: [notes],
        store: memorySessionStore(),
        models,
        defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
        ports: {},
      }),
    ).toThrow(
      new TypeError(
        "Tool `count_notes` of agent `notes` takes options of the `pi` runtime, which the durable runtime cannot run",
      ),
    );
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
    let claiming!: () => void;
    const claimed = new Promise<void>((resolve) => {
      claiming = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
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
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let returned!: () => void;
    const returning = new Promise<void>((resolve) => {
      returned = resolve;
    });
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
    expect(entries.map(({ entry }) => entry.type)).toEqual(["user", "assistant", "claim"]);
  });

  it("ends a run with time_limit once its requests and tool calls worked longer than its limit, stopping the call going on", async () => {
    const replies = [
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-2" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ];
    await withLimit(200, replies, {}, async ({ session, requests }) => {
      await session.submit({ text: "Go slow", requestId: "m1" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["s-1", "ok"],
        ["s-2", "aborted"],
      ]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "200 ms" });
      expect(requests()).toBe(2);
    });
  });

  it("starts no call and sends no request once a run's time is spent by a call that ignored its stop", async () => {
    const stubborn = (id: string) => fauxToolCall("stubborn", {}, { id });
    const replies = [
      fauxAssistantMessage([stubborn("t-1"), stubborn("t-2")], { stopReason: "toolUse" }),
      fauxAssistantMessage(stubborn("t-3"), { stopReason: "toolUse" }),
    ];
    await withLimit(100, replies, {}, async ({ session, requests, ran }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      await read(session, runEnds(1)).done;
      await session.submit({ text: "Go again", requestId: "m2" });
      const { events, done } = read(session, runEnds(2));
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["t-1", "ok"],
        ["t-2", "aborted"],
        ["t-3", "ok"],
      ]);
      expect(
        events.filter((event) => event.type === "run:end").map((event) => event.type === "run:end" && event.code),
      ).toEqual(["time_limit", "time_limit"]);
      expect(ran).toEqual(["t-1", "t-3"]);
      expect(requests()).toBe(2);
    });
  });

  it("does not count a run's wait for an approval toward its time limit", async () => {
    const replies = [
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "r-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Removed a."),
    ];
    await withLimit(100, replies, {}, async ({ session }) => {
      await session.submit({ text: "Remove a", requestId: "m1" });
      await read(session, (events) => events.some((event) => event.type === "approval:request")).done;
      await new Promise((resolve) => setTimeout(resolve, 200));
      await session.approve([{ toolCallId: "r-1", approved: true }]);
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "done" });
    });
  });

  it("asks for no approval once a run's time is spent, and ends the call that would wait for it", async () => {
    const replies = [
      fauxAssistantMessage(
        [fauxToolCall("stubborn", {}, { id: "t-1" }), fauxToolCall("remove", { key: "a" }, { id: "r-1" })],
        { stopReason: "toolUse" },
      ),
    ];
    await withLimit(100, replies, {}, async ({ session, requests }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.some((event) => event.type === "approval:request")).toBe(false);
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["t-1", "ok"],
        ["r-1", "aborted"],
      ]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "100 ms" });
      expect(requests()).toBe(1);
    });
  });

  it("takes no steer into a run whose time is spent, and leaves it waiting for the next run", async () => {
    const replies = [fauxAssistantMessage(fauxToolCall("stubborn", {}, { id: "t-1" }), { stopReason: "toolUse" })];
    await withLimit(100, replies, {}, async ({ session, requests, ran }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      await pollUntil(() => ran.length === 1);
      const { submissionId } = await session.submit({ text: "Hurry", requestId: "m2", whenBusy: "steer" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.flatMap((event) => (event.type === "user" ? [event.text] : []))).toEqual(["Go"]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "100 ms" });
      expect(requests()).toBe(1);
      expect(await session.withdraw(submissionId)).toEqual({ outcome: "withdrawn" });
    });
  });

  it("ends the calls of a reply that came back whole after its run's time ran out, so the model reads none unanswered", async () => {
    const late = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" });
    };
    let roles: string[] = [];
    const next: FauxResponseStep = (context) => {
      roles = context.messages.map((message) => message.role);
      return fauxAssistantMessage("Hello.");
    };
    await withLimit(100, [late, next], { ignoresAbort: true }, async ({ session }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["s-1", "aborted"],
      ]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "100 ms" });
      await session.submit({ text: "Hi", requestId: "m2" });
      await read(session, runEnds(2)).done;
      expect(roles).toEqual(["system", "user", "assistant", "toolResult", "user"]);
    });
  });

  it("ends a call whose ports the time limit or an abort stopped as aborted, and reports no failure of its ports", async () => {
    let resolving = 0;
    const portsFor: PortsResolver<object> = ({ signal }) =>
      new Promise((_resolve, reject) => {
        resolving += 1;
        signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
    const replies = [
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-2" }), { stopReason: "toolUse" }),
    ];
    await withLimit(100, replies, { portsFor }, async ({ session, reports }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      await read(session, runEnds(1)).done;
      await session.submit({ text: "Go again", requestId: "m2" });
      await pollUntil(() => resolving === 2);
      await session.abort();
      const { events, done } = read(session, runEnds(2));
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["s-1", "aborted"],
        ["s-2", "aborted"],
      ]);
      expect(
        events.filter((event) => event.type === "run:end").map((event) => event.type === "run:end" && event.code),
      ).toEqual(["time_limit", "aborted"]);
      expect(reports).toEqual([]);
    });
  });

  it("refuses an ask without deliverReply, as an invalid request", async () => {
    await withAsked({}, async ({ session }) => {
      await expect(session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE })).rejects.toThrow(
        new InvalidRequestError("This runtime cannot reply to an ask: it has no `deliverReply`"),
      );
    });
  });

  it("stops a delivery when its session is deleted, and sends nothing more", async () => {
    let calls = 0;
    let stopped!: () => void;
    const stop = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const deliverReply: DeliverReply = (_reply, signal) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => (stopped(), reject(signal.reason)), { once: true });
      });
    };
    await withAsked({ deliverReply }, async ({ session }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(() => calls === 1);
      await session.delete();
      await stop;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toBe(1);
    });
  });

  it("ends the run when its request overflows the window again after its compaction", async () => {
    await withNotes(
      [noted, overflowed, fauxAssistantMessage("SUMMARY: the first note."), overflowed],
      {},
      async (notes) => {
        await notes.session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
        await read(notes.session, runEnds(1)).done;
        await notes.session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
        const { events, done } = read(notes.session, runEnds(2));
        await done;
        expect(events.at(-1)).toEqual({
          type: "run:end",
          reason: "error",
          code: "model_error",
          error: OVERFLOW,
        });
        expect(notes.requests).toHaveLength(4);
      },
    );
  });
});

const LONG_MESSAGE_TOKENS = KEEP_RECENT_TOKENS + 3_000;
const CHARS_PER_TOKEN = 3.5;
const FILLER = "apples and pears ";

const long = (marker: string) =>
  `${marker} ${FILLER.repeat(Math.ceil((LONG_MESSAGE_TOKENS * CHARS_PER_TOKEN) / FILLER.length))}`;
const noted = fauxAssistantMessage("Noted.");
const OVERFLOW = "prompt is too long: 213462 tokens > 200000 maximum";
const overflowed = fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERFLOW });

type Session = ReturnType<ReturnType<DurableRuntime["get"]>["session"]>;

async function withNotes(
  replies: readonly FauxResponseStep[],
  {
    contextWindow = 128_000,
    retry,
    onUsage,
    onReport,
    store = memorySessionStore(),
  }: {
    contextWindow?: number;
    store?: SessionStore;
    retry?: DurableRuntimeOptions<object>["retry"];
    onUsage?: DurableRuntimeOptions<object>["onUsage"];
    onReport?: DurableRuntimeOptions<object>["onReport"];
  },
  body: (notes: { session: Session; requests: string[] }) => Promise<void>,
): Promise<void> {
  const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
  const faux = fauxProvider({ models: [{ id: "notes", contextWindow }] });
  const requests: string[] = [];
  faux.setResponses(
    replies.map((reply): FauxResponseStep => (context, options, state, model) => {
      requests.push(JSON.stringify(context.messages));
      return typeof reply === "function" ? reply(context, options, state, model) : reply;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = createDurableRuntime({
    agents: [agent],
    store,
    models,
    defaultModel: { provider: faux.provider.id, modelId: "notes" },
    ports: {},
    ...(retry !== undefined && { retry }),
    ...(onUsage !== undefined && { onUsage }),
    ...(onReport !== undefined && { onReport }),
  });
  try {
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await body({ session: instance.session(id), requests });
  } finally {
    await runtime.close();
  }
}

function read(session: Session, until: (events: readonly MotokoEvent[]) => boolean) {
  const events: MotokoEvent[] = [];
  const done = (async () => {
    for await (const { event } of session.events()) {
      events.push(event);
      if (until(events)) return;
    }
  })();
  return { events, done };
}

const runEnds = (count: number) => (events: readonly MotokoEvent[]) =>
  events.filter((event) => event.type === "run:end").length >= count;

const compactionOf = (events: readonly MotokoEvent[]) =>
  events.filter((event) => event.type.startsWith("compaction:") || event.type === "session:compacted");

function hangingUntilAborted(): { reply: FauxResponseStep; requested: Promise<void> } {
  let requested!: () => void;
  return {
    requested: new Promise((resolve) => {
      requested = resolve;
    }),
    reply: (_context, options) =>
      new Promise((resolve) => {
        requested();
        const stop = () => resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "aborted" }));
        if (options?.signal?.aborted === true) stop();
        else options?.signal?.addEventListener("abort", stop, { once: true });
      }),
  };
}

type Started = Pick<DeferredContext, "requestId" | "replyTo">;

async function withAsker(
  options: {
    store?: SessionStore;
    cancel?: () => Promise<void>;
    onReport?: (report: DurableReport) => void;
  },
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
    ...(options.cancel !== undefined && { cancel: options.cancel }),
  });
  const agent = defineAgent({ kind: "asker", instructions: "You ask others.", tools: [ask] });
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("ask", { question: "Why?" }, { id: "q-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Bob says: because."),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = createDurableRuntime({
    agents: [agent],
    store: options.store ?? memorySessionStore(),
    models,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    ports: {},
    ...(options.onReport !== undefined && { onReport: options.onReport }),
  });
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

async function withLimit(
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
  const remove = defineTool({
    name: "remove",
    description: "Delete a note",
    tier: "write",
    parameters: z.object({ key: z.string() }),
    execute: async ({ key }) => ({ text: `deleted ${key}` }),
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

const ALICE: ReplyAddress = {
  scope: { kind: "asker", name: "alice" },
  sessionId: "s-a",
  toolCallId: "q-1",
  token: "t",
};

async function pollUntil(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let checks = 0; checks < 1_000; checks++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("It never held");
}

async function withAsked(
  {
    deliverReply,
    replies = [fauxAssistantMessage("Because.")],
    store = memorySessionStore(),
  }: {
    deliverReply?: DeliverReply;
    replies?: FauxResponseStep[];
    store?: SessionStore;
  },
  body: (asked: {
    session: Session;
    reports: DurableReport[];
    pending: () => Promise<SessionDoc["replies"]>;
  }) => Promise<void>,
): Promise<void> {
  const remove = defineTool({
    name: "remove",
    description: "Delete a note",
    tier: "write",
    parameters: z.object({ key: z.string() }),
    execute: async ({ key }) => ({ text: `deleted ${key}` }),
  });
  const agent = defineAgent({
    kind: "answers",
    instructions: "You answer.",
    tools: [remove],
    policy: { requiresApproval: ["write"] },
  });
  const faux = fauxProvider();
  faux.setResponses(replies);
  const models = createModels();
  models.setProvider(faux.provider);
  const reports: DurableReport[] = [];
  const runtime = createDurableRuntime({
    agents: [agent],
    store,
    models,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    ports: {},
    ...(deliverReply !== undefined && { deliverReply }),
    onReport: (report) => reports.push(report),
  });
  try {
    const instance = runtime.get(agent, "bob");
    const session = instance.session((await instance.createSession()).id);
    const pending = async () => (await store.read(instance.scope, session.id))?.doc.replies;
    await body({ session, reports, pending });
  } finally {
    await runtime.close();
  }
}
