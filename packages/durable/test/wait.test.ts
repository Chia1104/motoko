import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vite-plus/test";

import { defineAgent, InstanceClosedError, SessionNotFoundError } from "@chia1104/motoko-core";

import { memoryLiveChannel, memorySessionStore } from "../src/index.ts";
import type { LiveChannel, SessionStore } from "../src/index.ts";

import { fauxRuntime, noted, withNotes, read, runEnds, recordingEntries, withAsked } from "./helpers.ts";

describe("the durable runtime's wait", () => {
  it("rejects a wait with SessionNotFoundError for a session deleted while the wait read its entries", async () => {
    const store = memorySessionStore();
    let holding = false;
    const { promise: entered, resolve: entering } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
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
    const { promise: entered, resolve: entering } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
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
    const { runtime } = fauxRuntime(agent, [noted], { store: held });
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
      const { promise: read, resolve: reading } = Promise.withResolvers<void>();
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
      const { runtime } = fauxRuntime(agent, [noted], { store: held });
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

  it.each([
    { option: {}, recheckMs: 10_000 },
    { option: { waitRecheckMs: 500 }, recheckMs: 500 },
  ])(
    "reads the session again after $recheckMs ms when the live channel lost the notice a wait waits for",
    async ({ option, recheckMs }) => {
      const live = memoryLiveChannel();
      let deaf = false;
      const lossy: LiveChannel = {
        publish: (topic, notice) => (deaf && notice.type === "changed" ? undefined : live.publish(topic, notice)),
        subscribe: (topic, listener) => live.subscribe(topic, listener),
      };
      const replies = [
        fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-1" }), { stopReason: "toolUse" }),
      ];
      await withAsked({ replies, live: lossy, ...option }, async ({ session }) => {
        try {
          await session.submit({ text: "Remove a", requestId: "m1" });
          await read(session, (events) => events.some((event) => event.type === "approval:request")).done;
          const queued = await session.submit({ text: "Later", requestId: "m2" });
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const waiting = session.wait(queued.submissionId);
          await vi.advanceTimersByTimeAsync(0);
          deaf = true;
          await session.withdraw(queued.submissionId);
          const now = () => Promise.race([waiting, new Promise((resolve) => setImmediate(resolve, "still waiting"))]);
          await vi.advanceTimersByTimeAsync(recheckMs - 1);
          expect(await now()).toBe("still waiting");
          await vi.advanceTimersByTimeAsync(1);
          expect(await now()).toEqual({ status: "unanswered", reason: "withdrawn" });
        } finally {
          vi.useRealTimers();
        }
      });
    },
  );

  it("reads a wait's entries from the one its input became, not from the log's start", async () => {
    const store = memorySessionStore();
    const { recorded, reads } = recordingEntries(store);
    await withNotes([noted, noted, noted], { store: recorded }, async ({ session }) => {
      await session.submit({ text: "Note apples", requestId: "m1" });
      await session.submit({ text: "Note pears", requestId: "m2" });
      const third = await session.submit({ text: "Note plums", requestId: "m3" });
      await read(session, runEnds(3)).done;
      const { doc } = (await store.read({ kind: "notes", name: "a" }, session.id))!;
      const placed = Object.values(doc.submissions).find((known) => known.submissionId === third.submissionId)?.placed;
      reads.length = 0;
      expect(await session.wait(third.submissionId)).toEqual({ status: "answered", text: "Noted." });
      expect(placed).toBeGreaterThan(1);
      expect(reads.flat().filter(({ seq }) => seq < placed!)).toEqual([]);
    });
  });
});
