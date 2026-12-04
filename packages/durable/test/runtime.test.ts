import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDeferredTool, defineTool } from "@chia1104/motoko-core";
import type { DeferredContext } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { AgentWireEvent } from "@chia1104/motoko-wire";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { DurableReport, DurableRuntime, DurableRuntimeOptions, SessionStore } from "../src/index.ts";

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
        // The answer's commit waits until the test aborts, so it lands on a session the abort changed.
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
      const events: AgentWireEvent[] = [];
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
    const readUntilRetry = async (session: { events(): AsyncIterable<{ event: AgentWireEvent }> }) => {
      const events: AgentWireEvent[] = [];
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
    // The process stops right after the call's claim lands, before the call runs.
    const memory = memorySessionStore();
    let cut = false;
    const store: SessionStore = {
      ...memory,
      async commit(scope, id, change) {
        const committed = await memory.commit(scope, id, change);
        if (committed && !cut && change.entries.some(({ entry }) => entry.type === "claim")) {
          cut = true;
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
      const events: AgentWireEvent[] = [];
      for await (const { event } of instance.session(id).events()) {
        events.push(event);
        if (event.type === "run:end") break;
      }
      expect(cut).toBe(true);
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
      // withNotes closes the runtime once this returns, which must not wait for the provider.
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

/** 22,832 estimated tokens: enough that a compaction keeps the newest such message and summarizes the one before. */
const long = (marker: string) => `${marker} ${"apples and pears ".repeat(4_700)}`;
const noted = fauxAssistantMessage("Noted.");
const OVERFLOW = "prompt is too long: 213462 tokens > 200000 maximum";
const overflowed = fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERFLOW });

type Session = ReturnType<ReturnType<DurableRuntime["get"]>["session"]>;

/**
 * Runs `body` on a new session of a note-taking agent, on a faux model that sends `replies`. Its `contextWindow`
 * defaults to 128,000 tokens.
 */
async function withNotes(
  replies: readonly FauxResponseStep[],
  { contextWindow = 128_000, retry }: { contextWindow?: number; retry?: DurableRuntimeOptions<object>["retry"] },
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
    store: memorySessionStore(),
    models,
    defaultModel: { provider: faux.provider.id, modelId: "notes" },
    ports: {},
    ...(retry !== undefined && { retry }),
  });
  try {
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await body({ session: instance.session(id), requests });
  } finally {
    await runtime.close();
  }
}

/** Reads the session's events from its start until `until` holds of those read. */
function read(session: Session, until: (events: readonly AgentWireEvent[]) => boolean) {
  const events: AgentWireEvent[] = [];
  const done = (async () => {
    for await (const { event } of session.events()) {
      events.push(event);
      if (until(events)) return;
    }
  })();
  return { events, done };
}

const runEnds = (count: number) => (events: readonly AgentWireEvent[]) =>
  events.filter((event) => event.type === "run:end").length >= count;

const compactionOf = (events: readonly AgentWireEvent[]) =>
  events.filter((event) => event.type.startsWith("compaction:") || event.type === "session:compacted");

/** A model reply that comes only once its request is aborted, and a promise of the request. */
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

/** What a deferred call's `start` got: its request ID and its reply address. */
type Started = Pick<DeferredContext, "requestId" | "replyTo">;

/**
 * Runs `body` on a new session of an agent with one deferred tool, `ask`, whose `start` records what it got. The model
 * calls it once as `q-1`, then answers.
 */
async function withAsker(
  options: {
    store?: SessionStore;
    cancel?: () => Promise<void>;
    onReport?: (report: DurableReport) => void;
  },
  body: (asker: {
    session: Session;
    started: Started[];
    events: (until: (events: readonly AgentWireEvent[]) => boolean) => Promise<readonly AgentWireEvent[]>;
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
    const events = async (until: (events: readonly AgentWireEvent[]) => boolean) => {
      const reading = read(session, until);
      await reading.done;
      return reading.events;
    };
    await body({ session, started, events });
  } finally {
    await runtime.close();
  }
}
