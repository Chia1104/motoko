import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool, ModelsUnavailableError } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { DurableReport, DurableUsage, SessionStore } from "../src/index.ts";

import {
  endsOf,
  fauxRuntime,
  hangingUntilAborted,
  long,
  noted,
  onFirst,
  OVERFLOW,
  overflowed,
  pollUntil,
  withNotes,
  read,
  runEnds,
} from "./helpers.ts";
import type { Session } from "./helpers.ts";

describe("the durable runtime", () => {
  it("ends a run as aborted when the abort lands while the model's answer commits", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const { promise: atEnd, resolve: reached } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const store = onFirst(memorySessionStore(), "end", async (commit) => {
      reached();
      await released;
      return commit();
    });
    const { runtime } = fauxRuntime(agent, [fauxAssistantMessage("Hello there.")], { store });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "Hi", requestId: "m1" });
      await atEnd;
      await session.abort();
      release();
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

  it("ends an aborted run whose step died with its model request, once that step had its time", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const { promise: requested, resolve: request } = Promise.withResolvers<void>();
    // The step that sends it never comes back, as in a process that died.
    const lost: FauxResponseStep = () => {
      request();
      return new Promise(() => undefined);
    };
    const { runtime } = fauxRuntime(agent, [lost], { start: () => undefined });
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession();
      const session = instance.session(id);
      const ref = { scope: instance.scope, sessionId: id };
      const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
      void runtime.advance(ref);
      await requested;
      vi.useFakeTimers({ toFake: ["Date"] });
      await session.abort();
      expect(await runtime.advance(ref)).toEqual({ kind: "sleep", ms: 3_000 });
      vi.setSystemTime(Date.now() + 1_000);
      await session.abort();
      expect(await runtime.advance(ref)).toEqual({ kind: "sleep", ms: 2_000 });
      vi.setSystemTime(Date.now() + 2_000);
      expect(await runtime.advance(ref)).toEqual({ kind: "continue" });
      expect(await session.wait(submissionId)).toEqual({ status: "unanswered", reason: "aborted", code: "aborted" });
    } finally {
      vi.useRealTimers();
      await runtime.close();
    }
  });

  it("keeps the reply an abort stopped when a second step's request of the run failed beside it", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const text = "Apples and pears. ".repeat(200);
    const faux = fauxProvider({ tokensPerSecond: 50, tokenSize: { min: 2, max: 2 } });
    faux.setResponses([
      fauxAssistantMessage(text),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
      start: () => undefined,
      retry: { baseDelayMs: 60 * 60_000 },
    });
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession();
      const session = instance.session(id);
      const ref = { scope: instance.scope, sessionId: id };
      await session.submit({ text: "Hi", requestId: "m1" });
      const streamed = read(session, (events) => events.some((event) => event.type === "assistant:delta"));
      const first = runtime.advance(ref);
      await streamed.done;
      expect((await runtime.advance(ref)).kind).toBe("sleep");
      const { events, done } = read(session, runEnds(1));
      await session.abort();
      await Promise.all([runtime.advance(ref), first]);
      await done;
      const replies = foldEvents(events).items.flatMap((item) => (item.kind === "assistant" ? [item.text] : []));
      expect(replies).toHaveLength(1);
      expect(replies[0]).not.toBe("");
      expect(text.startsWith(replies[0]!)).toBe(true);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "aborted", code: "aborted" });
      expect((await session.usage()).total.output).toBeGreaterThan(0);
    } finally {
      await runtime.close();
    }
  });

  it("hands back what an abort took to the abort after it, when the driver's start failed", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    let down = false;
    let starts = 0;
    const start = () => {
      if (down) throw new Error("The job queue is down");
      starts += 1;
    };
    const { runtime } = fauxRuntime(agent, [], { start });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "Hi", requestId: "m1" });
      const { submissionId } = await session.submit({ text: "Later", requestId: "m2" });
      down = true;
      await expect(session.abort()).rejects.toThrow("The job queue is down");
      down = false;
      starts = 0;
      expect(await session.abort()).toEqual({ withdrawn: [{ submissionId, text: "Later", whenBusy: "queue" }] });
      expect(starts).toBe(1);
      expect(await session.abort()).toEqual({ withdrawn: [] });
    } finally {
      await runtime.close();
    }
  });

  it("reads the run's log of the renamed session alone for its status, not those of the scope's other runs", async () => {
    const remove = defineTool({
      name: "remove",
      description: "Delete a note",
      tier: "write",
      parameters: z.object({}),
      execute: async () => ({ text: "deleted" }),
    });
    const agent = defineAgent({
      kind: "notes",
      instructions: "You take notes.",
      tools: [remove],
      policy: { requiresApproval: ["write"] },
    });
    const memory = memorySessionStore();
    const read: string[] = [];
    const store: SessionStore = {
      ...memory,
      entries(scope, id, after) {
        read.push(id);
        return memory.entries(scope, id, after);
      },
    };
    const call = (id: string) => fauxAssistantMessage(fauxToolCall("remove", {}, { id }), { stopReason: "toolUse" });
    const { runtime } = fauxRuntime(agent, [call("r-1"), call("r-2")], { store });
    try {
      const instance = runtime.get(agent, "a");
      const ids: string[] = [];
      for (const requestId of ["m1", "m2"]) {
        const { id } = await instance.createSession();
        const session = instance.session(id);
        await session.submit({ text: "Remove it", requestId });
        for await (const { event } of session.events()) if (event.type === "approval:request") break;
        ids.push(id);
      }
      read.length = 0;
      expect((await instance.session(ids[0]!).rename("First")).status).toBe("awaiting_approval");
      expect(new Set(read)).toEqual(new Set([ids[0]]));
      read.length = 0;
      expect((await instance.listSessions()).map(({ status }) => status)).toEqual([
        "awaiting_approval",
        "awaiting_approval",
      ]);
      expect(new Set(read)).toEqual(new Set(ids));
    } finally {
      await runtime.close();
    }
  });

  it("shows a reader who comes during a later run's retry that it waits, as a reader there all along sees", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const replies = [
      fauxAssistantMessage("Hello there."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
    ];
    const { runtime } = fauxRuntime(agent, replies, { retry: { baseDelayMs: 60 * 60_000 } });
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

  it("stops a run at the retry of its first request once the request that failed spent the budget", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const replies = [
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      fauxAssistantMessage("Hello there."),
    ];
    const { runtime, faux } = fauxRuntime(agent, replies, { retry: { baseDelayMs: 1 } });
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession({ budget: { maxTokens: 1 } });
      const session = instance.session(id);
      const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", code: "budget_exceeded" });
      expect(faux.state.callCount).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("runs a session that set no thinking level at the runtime's level as deployed, and keeps one a session set", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const levels: unknown[] = [];
    const reply: FauxResponseStep = (_context, options) => {
      levels.push(options?.reasoning);
      return fauxAssistantMessage("Hello there.");
    };
    const store = memorySessionStore();
    const start = (thinkingLevel: "low" | "high") =>
      fauxRuntime(agent, [reply, reply], { store, thinkingLevel }).runtime;
    const first = start("low");
    const unset = await first.get(agent, "a").createSession();
    const set = await first.get(agent, "a").createSession({ thinkingLevel: "medium" });
    await first.close();

    const deployed = start("high");
    try {
      const instance = deployed.get(agent, "a");
      expect((await instance.session(unset.id).settings()).thinkingLevel).toBe("high");
      expect((await instance.session(set.id).settings()).thinkingLevel).toBe("medium");
      for (const { id } of [unset, set]) {
        const session = instance.session(id);
        await session.wait((await session.submit({ text: "Hi", requestId: "m1" })).submissionId);
      }
      expect(levels).toEqual(["high", "medium"]);
    } finally {
      await deployed.close();
    }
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
          "faux-1",
        ]),
      );
      const shown = events.flatMap((event) => (event.type === "assistant:end" ? [event.usage] : []));
      const answeredRequests = usages.slice(1, 3);
      expect(answeredRequests.map(({ usage }) => usage)).toEqual(shown);
    });
  });

  it("reports each model request its provider failed, with the provider's own words, and which was the last", async () => {
    const reports: DurableReport[] = [];
    const failed = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });
    const busy = "503 Service Unavailable";
    const refused = "401 Incorrect API key provided: sk-secret";
    const replies = [failed(busy), noted, failed(refused), noted, failed(refused)];
    const options = {
      retry: { baseDelayMs: 1 },
      onReport: (report: DurableReport) => void reports.push(report),
    };
    await withNotes(replies, options, async ({ session }) => {
      for (const [requestId, text] of [
        ["m1", long("FIRST-NOTE")],
        ["m2", "Again"],
        ["m3", long("SECOND-NOTE")],
      ] as const) {
        await session.wait((await session.submit({ text, requestId })).submissionId);
      }
      await session.compact();
      await read(session, (events) => events.at(-1)?.type === "compaction:end").done;
      expect(reports).toMatchObject([
        { kind: "request_failed", purpose: "reply", error: busy, attempt: 1, gaveUp: false },
        { kind: "request_failed", purpose: "reply", error: refused, attempt: 1, gaveUp: true },
        { kind: "request_failed", purpose: "compaction", error: refused, attempt: 1, gaveUp: true },
      ]);
      expect(reports[0]).toMatchObject({ sessionId: session.id, model: { modelId: "faux-1" } });
    });
  });

  it("reports an overflow whose run goes on with a compaction, and a summary that is none", async () => {
    const reports: DurableReport[] = [];
    const cut = fauxAssistantMessage("Half a", { stopReason: "length" });
    const options = { onReport: (report: DurableReport) => void reports.push(report) };
    await withNotes([noted, overflowed, cut], options, async ({ session }) => {
      await session.wait((await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" })).submissionId);
      const { submissionId } = await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      expect(await session.wait(submissionId)).toMatchObject({
        status: "unanswered",
        code: "model_error",
        error: OVERFLOW,
      });
      expect(reports).toMatchObject([
        { kind: "request_failed", purpose: "reply", error: OVERFLOW, attempt: 1, gaveUp: false },
        { kind: "request_failed", purpose: "compaction", attempt: 1, gaveUp: true },
      ]);
      expect(reports[1]).toMatchObject({ error: "Summarization hit the token limit; the summary is incomplete" });
    });
  });

  it("reports a failed request that an abort keeps from being sent again as the last one", async () => {
    const reports: DurableReport[] = [];
    const store = memorySessionStore();
    let session: Session | undefined;
    const busy = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
    let aborting: Promise<unknown> | undefined;
    const commits: SessionStore = {
      ...store,
      async commit(scope, id, commit) {
        // The abort lands between the response and the commit of its retry.
        if (commit.doc.retry !== undefined && aborting === undefined) {
          aborting = session!.abort();
          await pollUntil(async () => (await store.read(scope, id))!.doc.abort !== undefined);
        }
        return store.commit(scope, id, commit);
      },
    };
    const options = { store: commits, onReport: (report: DurableReport) => void reports.push(report) };
    await withNotes([busy], options, async (notes) => {
      session = notes.session;
      await session.wait((await session.submit({ text: "Note this", requestId: "m1" })).submissionId);
      await aborting;
      expect(reports).toMatchObject([{ kind: "request_failed", purpose: "reply", attempt: 1, gaveUp: true }]);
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

  it("reports a step that throws as advance_failed, and calls it again", async () => {
    const reports: DurableReport[] = [];
    const broken = new Error("The database is down");
    const memory = memorySessionStore();
    let failing = false;
    const store: SessionStore = {
      ...memory,
      async read(scope, id) {
        if (failing) {
          failing = false;
          throw broken;
        }
        return memory.read(scope, id);
      },
      async commit(scope, id, change) {
        const written = await memory.commit(scope, id, change);
        // The first read after the input's commit is the first step's.
        failing = reports.length === 0;
        return written;
      },
    };
    const options = { store, onReport: (report: DurableReport) => void reports.push(report) };
    await withNotes([noted], options, async ({ session }) => {
      const { submissionId } = await session.submit({ text: "Note apples", requestId: "m1" });
      expect(await session.wait(submissionId, { signal: AbortSignal.timeout(5_000) })).toMatchObject({
        status: "answered",
      });
      expect(reports).toEqual([
        { scope: { kind: "notes", name: "a" }, sessionId: session.id, kind: "advance_failed", error: broken },
      ]);
    });
  });

  it("keeps the result of a call that runs as a configure lowers maxToolCalls and another step comes", async () => {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: running, resolve: run } = Promise.withResolvers<void>();
    const look = defineTool({
      name: "look",
      description: "Look a note up",
      tier: "read",
      replay: "safe",
      parameters: z.object({ key: z.string() }),
      execute: async ({ key }) => {
        if (key === "b") {
          run();
          await released;
        }
        return { text: `note ${key}` };
      },
    });
    const agent = defineAgent({ kind: "looks", instructions: "You look notes up.", tools: [look] });
    const calls = ["a", "b"].map((key) => fauxToolCall("look", { key }, { id: `look-${key}` }));
    const replies = [fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage("Done.")];
    const { runtime } = fauxRuntime(agent, replies);
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession();
      const session = instance.session(id);
      const { events, done } = read(session, runEnds(1));
      await session.submit({ text: "Look them up", requestId: "m1" });
      await running;
      await session.configure({ maxToolCalls: 1 });
      const beside = runtime.advance({ scope: instance.scope, sessionId: id });
      // A step that refuses the call ends before the call does.
      await Promise.race([beside, new Promise((resolve) => setTimeout(resolve, 50))]);
      release();
      await Promise.all([beside, done]);
      expect(endsOf(events)).toEqual([
        ["look-a", "ok"],
        ["look-b", "ok"],
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("sends a failed request again maxRetries times, and refuses a retry whose numbers are not ones", async () => {
    const unavailable = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
    for (const { maxRetries, requests } of [
      { maxRetries: 0, requests: 1 },
      { maxRetries: 2, requests: 3 },
    ]) {
      const replies = Array.from({ length: 5 }, () => unavailable);
      await withNotes(replies, { retry: { maxRetries, baseDelayMs: 1 } }, async ({ session, requests: sent }) => {
        await session.submit({ text: "Note apples", requestId: "m1" });
        await read(session, runEnds(1)).done;
        expect(sent).toHaveLength(requests);
      });
    }
    const refused = async (retry: { maxRetries?: number; baseDelayMs?: number }) =>
      withNotes([], { retry }, async () => undefined);
    // `Number(process.env.MAX_RETRIES)` with the variable unset is NaN, which no attempt number passes.
    await expect(refused({ maxRetries: Number.NaN })).rejects.toThrow(/`retry.maxRetries`/);
    await expect(refused({ maxRetries: -1 })).rejects.toThrow(/`retry.maxRetries`/);
    await expect(refused({ baseDelayMs: Number.NaN })).rejects.toThrow(/`retry.baseDelayMs`/);
    await expect(refused({ baseDelayMs: -1 })).rejects.toThrow(/`retry.baseDelayMs`/);
  });

  it("refuses options with both or neither of a static value and a resolver", () => {
    const models = createModels();
    const base = { agents: [defineAgent({ kind: "notes", instructions: "", tools: [] })], store: memorySessionStore() };
    // @ts-expect-error: neither `models` nor `modelsFor`
    expect(() => createDurableRuntime({ ...base, ports: {} })).toThrow(/exactly one of `models`/);
    // @ts-expect-error: both `models` and `modelsFor`
    expect(() => createDurableRuntime({ ...base, models, modelsFor: () => models, ports: {} })).toThrow(
      /exactly one of `models`/,
    );
    // @ts-expect-error: neither `ports` nor `portsFor`
    expect(() => createDurableRuntime({ ...base, models })).toThrow(/exactly one of `ports`/);
  });

  it("ends the run as model_error when modelsFor gives no Models, and reports it once", async () => {
    const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
    const reports: DurableReport[] = [];
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      // SAFETY: what a caller that does not typecheck may give, such as a lookup that found no models.
      modelsFor: async () => undefined as never,
      defaultModel: { provider: "faux", modelId: "notes" },
      ports: {},
      onReport: (report) => void reports.push(report),
    });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
      expect(await session.wait(submissionId, { signal: AbortSignal.timeout(2_000) })).toMatchObject({
        status: "unanswered",
        code: "model_error",
      });
      expect(reports.map(({ kind }) => kind)).toEqual(["models_failed"]);
    } finally {
      await runtime.close();
    }
  });

  it("ends a call whose ports fail with an error, and a run without its models or its model, reporting each throw", async () => {
    const whoami = defineTool({
      name: "whoami",
      description: "Say who you are",
      tier: "read",
      parameters: z.object({}),
      execute: async () => ({ text: "alice" }),
    });
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [whoami] });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("whoami", {}, { id: "w-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("I cannot say."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const noPorts = new Error("grants table unreachable");
    const noModels = new Error("keys table unreachable");
    let keysDown = false;
    const reports: DurableReport[] = [];
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      modelsFor: async () => {
        if (keysDown) throw noModels;
        return models;
      },
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      portsFor: async () => {
        throw noPorts;
      },
      onReport: (report) => void reports.push(report),
    });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const outcomeOf = async (requestId: string) =>
        session.wait((await session.submit({ text: "Who am I?", requestId })).submissionId);
      expect(await outcomeOf("m1")).toEqual({ status: "answered", text: "I cannot say." });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(endsOf(events)).toEqual([["w-1", "error"]]);
      const end = events.find((event) => event.type === "tool:end");
      keysDown = true;
      const { message } = new ModelsUnavailableError(instance.scope, noModels);
      expect(await outcomeOf("m2")).toEqual({
        status: "unanswered",
        reason: "error",
        code: "model_error",
        error: message,
      });
      const ref = { scope: instance.scope, sessionId: session.id };
      expect(reports).toEqual([
        { ...ref, kind: "ports_failed", toolCallId: end?.toolCallId, error: noPorts },
        { ...ref, kind: "models_failed", error: noModels },
      ]);
      keysDown = false;
      await session.configure({ model: { provider: "faux", modelId: "gone" } });
      expect(await outcomeOf("m3")).toMatchObject({ code: "no_model", error: "No model faux/gone" });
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
    expect(() => fauxRuntime(notes, [])).toThrow(
      new TypeError(
        "Tool `count_notes` of agent `notes` takes options of the `pi` runtime, which the durable runtime cannot run",
      ),
    );
  });

  it("reads no entries for a live reader when a commit changed the session's document alone", async () => {
    const store = memorySessionStore();
    let queries = 0;
    const counted: SessionStore = {
      ...store,
      entries: (scope, id, after) => {
        queries += 1;
        return store.entries(scope, id, after);
      },
    };
    const hanging = hangingUntilAborted();
    await withNotes([hanging.reply], { store: counted }, async ({ session }) => {
      await session.submit({ text: "Note apples", requestId: "m1" });
      await hanging.requested;
      const { events, done } = read(session, (seen) => seen.some((event) => event.type === "queue"));
      await pollUntil(() => events.some((event) => event.type === "user"));
      queries = 0;
      await session.submit({ text: "Note pears", requestId: "m2" });
      await done;
      expect(queries).toBe(0);
    });
  });
});
