// Each test expects what the core docs' "Usage and budgets" says, as motoko-pi runs it.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";

import { createPiRuntime } from "../src/index.ts";
import type { InstanceReport, PiRuntime } from "../src/index.ts";

import {
  deferred,
  durableMemoryHost,
  expectEveryResumeFolds,
  fauxModels,
  follow,
  memoryPlace,
  readUntil,
  runEnds,
} from "./helpers.ts";
import type { MemoryPlace } from "./helpers.ts";

const agent = defineAgent({ kind: "notes", instructions: "You keep notes.", tools: [] });

const runtimes: PiRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

function start(place: MemoryPlace, models: ReturnType<typeof fauxModels>, reports: InstanceReport[]) {
  const runtime = createPiRuntime({
    agents: [agent],
    host: durableMemoryHost(place),
    models: models.models,
    ports: {},
    defaultModel: models.model,
    onReport: (report) => reports.push(report),
    settings: { retry: { baseDelayMs: 1 } },
  });
  runtimes.push(runtime);
  return runtime;
}

describe("a budget on motoko-pi", () => {
  it("stops a run before its request in a stream that folds the same from any cursor and after a reopen", async () => {
    const place = memoryPlace();
    const models = fauxModels();
    const reports: InstanceReport[] = [];
    const answered = deferred();
    let requests = 0;
    models.faux.setResponses([
      async () => {
        requests += 1;
        await answered.promise;
        return fauxAssistantMessage("One.");
      },
      () => {
        requests += 1;
        return fauxAssistantMessage("Two.");
      },
    ]);
    const runtime = start(place, models, reports);
    const instance = runtime.get(agent, "alice");
    const { id } = await instance.createSession({ budget: { maxTokens: 1 } });
    const session = instance.session(id);
    const live = follow(session);
    await session.submit({ text: "One", requestId: "m1" });
    const { submissionId } = await session.submit({ text: "Two", requestId: "m2" });
    answered.resolve();
    const items = [...(await live.until((read) => runEnds(read) === 2))];
    const stopped = items.at(-1)?.event;
    expect(stopped).toMatchObject({ type: "run:end", reason: "error", code: "budget_exceeded" });
    await expectEveryResumeFolds(session, items);
    await live.stop();
    expect(requests).toBe(1);
    expect(reports).toEqual([]);

    await runtime.close();
    const reopened = start(place, models, reports).get(agent, "alice").session(id);
    const replayed = await readUntil(reopened, (_event, read) => runEnds(read) === 2);
    expect(replayed.at(-1)?.event).toEqual(stopped);
    const { error } = stopped as { error: string };
    expect(await reopened.wait(submissionId)).toEqual({
      status: "unanswered",
      reason: "error",
      code: "budget_exceeded",
      error,
    });
  });

  it("stops a run at the retry of its first request once the request that failed spent the budget", async () => {
    const models = fauxModels();
    models.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      fauxAssistantMessage("Hello there."),
    ]);
    const instance = start(memoryPlace(), models, []).get(agent, "alice");
    const { id } = await instance.createSession({ budget: { maxTokens: 1 } });
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
    expect(await session.wait(submissionId)).toMatchObject({ status: "unanswered", code: "budget_exceeded" });
    expect(models.faux.state.callCount).toBe(1);
  });
});
