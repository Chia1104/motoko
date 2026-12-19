// Each test expects what the durable docs' "What it runs" says of a session's inputs, of the change a call builds
// from a session's document alone, with no store and no driver.
import { describe, expect, it } from "vite-plus/test";

import { defineAgent, SessionBusyError } from "@chia1104/motoko-core";

import { aborted, configured, continued } from "../src/engine/calls.ts";
import { applied, takeInputs } from "../src/engine/doc.ts";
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
  it("takes the first steer and the first queued input at a run's start, and only the first steer at a later round", () => {
    const queue = [queued("q-1"), queued("s-1", "steer"), queued("q-2"), queued("s-2", "steer")];
    const start = takeInputs(queue, "start");
    expect(start.entries).toMatchObject([{ submissionId: "q-1" }, { submissionId: "s-1", joined: "start" }]);
    expect(start.queue.map((input) => input.submissionId)).toEqual(["q-2", "s-2"]);
    const round = takeInputs(queue, "round");
    expect(round.entries).toMatchObject([{ submissionId: "s-1", joined: "round" }]);
    expect(round.queue.map((input) => input.submissionId)).toEqual(["q-1", "q-2", "s-2"]);
  });

  it("refuses a busy continue and a bad maxTurns, and treats an idle abort as a no-op", async () => {
    const busy: SessionDoc = { ...IDLE, head: 2, run: 1, active: true };
    await expect(call(busy, continued({ requestId: "r-10" }))).rejects.toThrow(SessionBusyError);
    expect((await call(IDLE, aborted)).change).toBeUndefined();
    expect(() => configured(agent, { maxTurns: 0 }, MODEL)).toThrow(RangeError);
  });
});
