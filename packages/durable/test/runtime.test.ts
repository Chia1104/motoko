import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { DurableReport, DurableUsage, SessionStore } from "../src/index.ts";

import { long, noted, withNotes, read, runEnds } from "./helpers.ts";

describe("the durable runtime", () => {
  it("ends a run as aborted when the abort lands while the model's answer commits", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("Hello there.")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const memory = memorySessionStore();
    let release: (() => void) | undefined;
    const { promise: atEnd, resolve: reached } = Promise.withResolvers<void>();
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
    const faux = fauxProvider();
    const call = (id: string) => fauxAssistantMessage(fauxToolCall("remove", {}, { id }), { stopReason: "toolUse" });
    faux.setResponses([call("r-1"), call("r-2")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const memory = memorySessionStore();
    const read: string[] = [];
    const store: SessionStore = {
      ...memory,
      entries(scope, id, after) {
        read.push(id);
        return memory.entries(scope, id, after);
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

  it("stops a run at the retry of its first request once the request that failed spent the budget", async () => {
    const agent = defineAgent({ kind: "answers", instructions: "You answer.", tools: [] });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      fauxAssistantMessage("Hello there."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
      retry: { baseDelayMs: 1 },
    });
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
    const faux = fauxProvider();
    const levels: unknown[] = [];
    faux.setResponses(
      [0, 1].map(() => (_context, options) => {
        levels.push(options?.reasoning);
        return fauxAssistantMessage("Hello there.");
      }),
    );
    const models = createModels();
    models.setProvider(faux.provider);
    const store = memorySessionStore();
    const start = (thinkingLevel: "low" | "high") =>
      createDurableRuntime({
        agents: [agent],
        store,
        models,
        defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
        ports: {},
        thinkingLevel,
      });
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
});
