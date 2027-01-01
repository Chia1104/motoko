// Each test expects what the durable docs' "How a session runs" says of a session's inputs, of the change a call builds
// from a session's document alone, with no store and no driver.
import { describe, expect, it } from "vite-plus/test";

import { withdrawn } from "../src/engine/calls.ts";
import { takeInputs } from "../src/engine/doc.ts";
import type { QueuedInput, SessionDoc } from "../src/index.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

const IDLE: SessionDoc = {
  createdAt: 1,
  updatedAt: 1,
  model: MODEL,
  providerSessionId: "provider-1",
  head: 0,
  active: false,
  queue: [],
  submissions: {},
};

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

  it("withdraws a queued input without reading the log", async () => {
    const doc: SessionDoc = {
      ...IDLE,
      head: 2,
      run: 1,
      queue: [queued("q-1")],
      submissions: { m1: { submissionId: "q-1" } },
    };
    const log = () => Promise.reject(new Error("The log was read"));
    const { result, change } = await withdrawn("q-1")({ stored: { id: "s-1", version: 1, doc }, log });
    expect(result).toMatchObject({ outcome: "withdrawn", input: { submissionId: "q-1" } });
    expect(change?.doc.queue).toEqual([]);
  });
});
