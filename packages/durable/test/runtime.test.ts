import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { AgentWireEvent } from "@chia1104/motoko-wire";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { SessionStore } from "../src/index.ts";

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
  it("shows a compaction's start, then its summary, then its end", async () => {
    const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage("Noted the first."),
      fauxAssistantMessage("Noted the second."),
      fauxAssistantMessage("SUMMARY: a note."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession();
      const session = instance.session(id);
      const long = (marker: string) => `${marker} ${"apples and pears ".repeat(4_700)}`;
      const events: AgentWireEvent[] = [];
      const reading = (async () => {
        for await (const { event } of session.events()) {
          events.push(event);
          if (event.type === "compaction:end") break;
        }
      })();
      await session.submit({ text: long("FIRST"), requestId: "m1" });
      await session.submit({ text: long("SECOND"), requestId: "m2" });
      while (events.filter((event) => event.type === "run:end").length < 2) await new Promise((r) => setTimeout(r, 5));
      await session.compact();
      await reading;
      expect(
        events.filter((event) => event.type.startsWith("compaction:") || event.type === "session:compacted"),
      ).toEqual([
        { type: "compaction:start", reason: "manual" },
        expect.objectContaining({ type: "session:compacted", summary: "SUMMARY: a note." }),
        { type: "compaction:end" },
      ]);
    } finally {
      await runtime.close();
    }
  });
});
