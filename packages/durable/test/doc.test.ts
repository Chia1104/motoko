// Each test expects what the durable docs' "What it runs" says of a session's inputs, of the change a call builds
// from a session's document alone, with no store and no driver.
import { describe, expect, it } from "vite-plus/test";

import { defineAgent, SessionBusyError, SessionOwnedError } from "@chia1104/motoko-core";

import { aborted, configured, continued, submitted } from "../src/engine/calls.ts";
import { applied, ended, takeInputs } from "../src/engine/doc.ts";
import type { Build, Built, Read } from "../src/engine/doc.ts";
import type { LoggedEntry, QueuedInput, SessionDoc } from "../src/index.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

const IDLE: SessionDoc = {
  createdAt: 1,
  updatedAt: 1,
  model: MODEL,
  head: 0,
  active: false,
  queue: [],
  submissions: {},
};

const agent = defineAgent({ kind: "notes", instructions: "Take notes.", tools: [] });

const reading = (doc: SessionDoc, log: LoggedEntry[] = []): Read => ({
  stored: { id: "s-1", version: 1, doc },
  log: async () => log,
});

/** The call's result and the session as its change leaves it, with the entries the change appends. */
async function call<T>(doc: SessionDoc, build: Build<T>): Promise<Built<T> & { doc: SessionDoc; log: LoggedEntry[] }> {
  const built = await build(reading(doc));
  if (built.change === undefined) return { ...built, doc, log: [] };
  const { doc: next, entries } = applied(doc, built.change);
  return { ...built, doc: next, log: entries };
}

const queued = (submissionId: string, whenBusy: QueuedInput["whenBusy"] = "queue"): QueuedInput => ({
  submissionId,
  text: submissionId,
  whenBusy,
  at: 1,
});

describe("a session's calls, as changes to its document", () => {
  it("starts a run with an input to an idle session, at the input's own entry", async () => {
    const { result, doc, log, restart } = await call(IDLE, submitted({ text: "hello", requestId: "r-1" }));
    expect(log).toEqual([{ seq: 1, entry: expect.objectContaining({ type: "user", text: "hello" }) }]);
    expect(doc).toMatchObject({ head: 1, run: 1, active: true, queue: [], firstMessage: "hello" });
    expect(doc.submissions["r-1"]).toEqual({ submissionId: result.submissionId, title: "hello", placed: 1 });
    expect(restart).toBe(true);
  });

  it("queues an input to a busy session, and returns the first result for a request sent again", async () => {
    const busy = (await call(IDLE, submitted({ text: "one", requestId: "r-1" }))).doc;
    const second = await call(busy, submitted({ text: "two", requestId: "r-2" }));
    expect(second.log).toEqual([]);
    expect(second.doc.queue).toMatchObject([{ text: "two", whenBusy: "queue" }]);
    const again = await call(second.doc, submitted({ text: "two", requestId: "r-2" }));
    expect(again.result).toEqual(second.result);
    expect(again.change).toBeUndefined();
    expect(again.restart).toBe(true);
  });

  it("refuses an input to a busy session that says reject, and one to a session a delegate's call owns", async () => {
    const busy = (await call(IDLE, submitted({ text: "one", requestId: "r-1" }))).doc;
    await expect(call(busy, submitted({ text: "two", requestId: "r-2", whenBusy: "reject" }))).rejects.toThrow(
      SessionBusyError,
    );
    const owned: SessionDoc = { ...IDLE, parent: { sessionId: "s-0", toolCallId: "c-1" } };
    await expect(call(owned, submitted({ text: "task", requestId: "r-1" }))).rejects.toThrow(SessionOwnedError);
    const delegated = await call(owned, submitted({ text: "task", requestId: "r-1" }, true));
    expect(delegated.doc.run).toBe(1);
  });

  it("takes the first steer and the first queued input at a run's start, and only the first steer at a later round", () => {
    const queue = [queued("q-1"), queued("s-1", "steer"), queued("q-2"), queued("s-2", "steer")];
    const start = takeInputs(queue, "start");
    expect(start.entries).toMatchObject([{ submissionId: "q-1" }, { submissionId: "s-1", joined: "start" }]);
    expect(start.queue.map((input) => input.submissionId)).toEqual(["q-2", "s-2"]);
    const round = takeInputs(queue, "round");
    expect(round.entries).toMatchObject([{ submissionId: "s-1", joined: "round" }]);
    expect(round.queue.map((input) => input.submissionId)).toEqual(["q-1", "q-2", "s-2"]);
  });

  it("starts the next run on a waiting input when a run ends done, and keeps the inputs a failed run left", () => {
    const busy: SessionDoc = { ...IDLE, head: 2, run: 1, active: true, queue: [queued("q-1")] };
    const done = applied(busy, ended(busy, { reason: "done" }));
    expect(done.entries.map(({ entry }) => entry.type)).toEqual(["end", "user"]);
    expect(done.doc).toMatchObject({ head: 4, run: 4, queue: [] });
    const failed = applied(busy, ended(busy, { reason: "error", code: "model_error", error: "boom" }));
    expect(failed.entries.map(({ entry }) => entry.type)).toEqual(["end"]);
    expect(failed.doc.run).toBeUndefined();
    expect(failed.doc.queue).toHaveLength(1);
  });

  it("carries a failed run on with a continue's own entry, which the inputs it left join", async () => {
    const left: SessionDoc = { ...IDLE, head: 3, queue: [queued("q-1")] };
    const { result, doc, log } = await call(left, continued({ requestId: "r-9" }));
    expect(log).toMatchObject([
      { seq: 4, entry: { type: "continue", submissionId: result.submissionId } },
      { seq: 5, entry: { type: "user", submissionId: "q-1", joined: "start" } },
    ]);
    expect(doc).toMatchObject({ run: 4, active: true, queue: [] });
    await expect(call(doc, continued({ requestId: "r-10" }))).rejects.toThrow(SessionBusyError);
  });

  it("marks a run for its next step to stop on abort, and drops the inputs that waited", async () => {
    const submissions = { "r-2": { submissionId: "q-1" } };
    const busy: SessionDoc = { ...IDLE, head: 2, run: 1, active: true, queue: [queued("q-1")], submissions };
    const stopping = await call(busy, aborted);
    expect(stopping.doc).toMatchObject({ abort: 1, queue: [], submissions: { "r-2": { dropped: true } } });
    expect(stopping.restart).toBe(true);
    const idle = await call(IDLE, aborted);
    expect(idle.change).toBeUndefined();
  });

  it("clears a setting changed to null, and refuses a bad change before it reads the session", async () => {
    const set: SessionDoc = { ...IDLE, maxTurns: 3, thinkingLevel: "high" };
    const { doc } = await call(set, configured(agent, { maxTurns: null, thinkingLevel: "low" }, MODEL));
    expect(doc.maxTurns).toBeUndefined();
    expect(doc.thinkingLevel).toBe("low");
    expect(() => configured(agent, { maxTurns: 0 }, MODEL)).toThrow(RangeError);
  });
});
