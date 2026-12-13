import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";

import { memorySessionStore } from "../src/index.ts";
import type { LoggedEntry, SessionStore } from "../src/index.ts";

import {
  advanceAll,
  drivenRuntime,
  long,
  noted,
  OVERFLOW,
  overflowed,
  withNotes,
  read,
  runEnds,
  compactionOf,
  hangingUntilAborted,
  pollUntil,
} from "./helpers.ts";

describe("the durable runtime's compaction", () => {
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

  it("asks for a summary of 1 token or more, even with a reserveTokens of 0", async () => {
    const maxTokens: (number | undefined)[] = [];
    const summary = fauxAssistantMessage("SUMMARY: a note.");
    await withNotes(
      [
        noted,
        noted,
        (_context, options) => {
          maxTokens.push(options?.maxTokens);
          return summary;
        },
      ],
      { compaction: { reserveTokens: 0 } },
      async ({ session }) => {
        const reading = read(session, (events) => events.at(-1)?.type === "compaction:end");
        await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
        await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
        await read(session, runEnds(2)).done;
        await session.compact();
        await reading.done;
        expect(maxTokens).toEqual([1]);
      },
    );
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

  it("compacts once the context passes the window less the app's reserveTokens", async () => {
    await withNotes(
      [noted, fauxAssistantMessage("SUMMARY: the first note."), noted],
      { compaction: { reserveTokens: 100_000 } },
      async (notes) => {
        const reading = read(notes.session, runEnds(2));
        await notes.session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
        await read(notes.session, runEnds(1)).done;
        await notes.session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
        await reading.done;
        expect(compactionOf(reading.events)[0]).toEqual({ type: "compaction:start", reason: "threshold" });
        expect(notes.requests).toHaveLength(3);
      },
    );
  });

  it("compacts neither at its threshold nor on an overflow when compaction is not enabled, but when asked", async () => {
    await withNotes(
      [noted, noted, overflowed, fauxAssistantMessage("SUMMARY: the notes.")],
      { contextWindow: 50_000, compaction: { enabled: false } },
      async (notes) => {
        const reading = read(notes.session, runEnds(3));
        await notes.session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
        await read(notes.session, runEnds(1)).done;
        await notes.session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
        await read(notes.session, runEnds(2)).done;
        await notes.session.submit({ text: "And a third.", requestId: "m3" });
        await reading.done;
        expect(compactionOf(reading.events)).toEqual([]);
        expect(reading.events.at(-1)).toMatchObject({ type: "run:end", reason: "error" });
        const compacted = read(notes.session, (events) => events.at(-1)?.type === "compaction:end");
        await notes.session.compact();
        await compacted.done;
        expect(compactionOf(compacted.events)[0]).toEqual({ type: "compaction:start", reason: "manual" });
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

  it("stops a summary request once another worker ended the aborted run it holds up", async () => {
    const summary = hangingUntilAborted();
    const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [] });
    const { runtime, deliver } = drivenRuntime(agent, [noted, summary.reply], { contextWindow: 50_000 });
    try {
      const instance = runtime.get(agent, "a");
      const session = instance.session((await instance.createSession()).id);
      const ref = { scope: instance.scope, sessionId: session.id };
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
      await advanceAll(runtime, ref);
      const { submissionId } = await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
      await runtime.advance(ref);
      const first = runtime.advance(ref);
      await summary.requested;
      await session.abort();
      await runtime.advance(ref);
      expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", reason: "aborted" });
      deliver();
      await first;
    } finally {
      await runtime.close();
    }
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
