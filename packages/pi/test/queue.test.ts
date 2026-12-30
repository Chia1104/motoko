import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTask, GenerationTask, hook, hookTask } from "@earendil-works/pi-durable";
import type { Extension, HarnessSettings } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { DeliverReply } from "@chia1104/motoko-core";
import { decodeCursor } from "@chia1104/motoko-wire";
import type { StreamItem } from "@chia1104/motoko-wire";

import {
  durableMemoryHost,
  eventually,
  expectEveryResumeFolds,
  fauxModels,
  fold,
  follow,
  isRunEnd,
  memoryHost,
  memoryPlace,
  openRuntime,
  readUntil,
  runEnds,
  settledTypes,
} from "./helpers.ts";

describe("inputs queued behind a run", () => {
  it("each run in turn, in the order they were submitted", async () => {
    const { hold, faux, instance } = setup();
    faux.setResponses([
      holdCall(1),
      fauxAssistantMessage("First answer."),
      fauxAssistantMessage("Second answer."),
      fauxAssistantMessage("Third answer."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);

    await session.submit({ text: "A", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b" });
    await session.submit({ text: "C", requestId: "c" });
    hold.release(1);

    const ends = (items: readonly { event: { type: string } }[]) =>
      items.filter((item) => item.event.type === "run:end").length;
    const items = await readUntil(session, (_event, read) => ends(read) === 3);

    expect(settledTypes(items)).toEqual([
      "run:start",
      "user",
      "assistant:end",
      "tool:start",
      "tool:end",
      "assistant:end",
      "run:end",
      "run:start",
      "user",
      "assistant:end",
      "run:end",
      "run:start",
      "user",
      "assistant:end",
      "run:end",
    ]);
    const texts = items.flatMap((item) => (item.event.type === "user" ? [item.event.text] : []));
    expect(texts).toEqual(["A", "B", "C"]);
    expect(items.filter((item) => item.event.type === "run:end").map((item) => item.event)).toEqual([
      { type: "run:end", reason: "done" },
      { type: "run:end", reason: "done" },
      { type: "run:end", reason: "done" },
    ]);
    const replayed = await readUntil(instance.session(id), (_event, read) => ends(read) === 3);
    expect(fold(replayed)).toEqual(fold(items));
  });
});

function holding() {
  const releases = new Map<number, PromiseWithResolvers<void>>();
  const started = new Map<number, PromiseWithResolvers<void>>();
  const of = (map: Map<number, PromiseWithResolvers<void>>, n: number) => {
    let found = map.get(n);
    if (found === undefined) {
      found = Promise.withResolvers<void>();
      map.set(n, found);
    }
    return found;
  };
  const tool = defineTool({
    name: "hold",
    description: "Hold until released",
    tier: "read",
    replay: "safe",
    parameters: z.object({ n: z.number() }),
    async execute({ n }, { signal }) {
      of(started, n).resolve();
      await Promise.race([
        of(releases, n).promise,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      return { text: `held ${n}` };
    },
  });
  return {
    tool,
    started: (n: number) => of(started, n).promise,
    release: (n: number) => of(releases, n).resolve(),
  };
}

const holdCall = (n: number) =>
  fauxAssistantMessage([fauxToolCall("hold", { n }, { id: `hold-${n}` })], { stopReason: "toolUse" });

const answerAfter = (opened: Promise<void>, text: string) => async () => {
  await opened;
  return fauxAssistantMessage(text);
};

const users = (items: readonly StreamItem[]) =>
  items.flatMap((item) => (item.event.type === "user" ? [item.event] : []));
const queues = (items: readonly StreamItem[]) =>
  items.flatMap((item) => (item.event.type === "queue" ? [item.event.items] : []));
function setup(options: { settings?: HarnessSettings } = {}) {
  const hold = holding();
  const agent = defineAgent({ kind: "steer", instructions: "You answer.", tools: [hold.tool] });
  const { faux, models, model } = fauxModels();
  const runtime = openRuntime({
    agents: [agent],
    host: memoryHost(),
    models,
    ports: {},
    defaultModel: model,
    ...(options.settings !== undefined && { settings: options.settings }),
  });
  return { hold, faux, instance: runtime.get(agent, "alice") };
}

describe("a queued input's configure", () => {
  it("waits in the run's wrap-up once the run answered, which every resume folds the same", async () => {
    const { hold, faux, instance } = setup();
    faux.setResponses([holdCall(1), fauxAssistantMessage("Held."), fauxAssistantMessage("Thought.")]);
    const session = instance.session((await instance.createSession()).id);
    const live = follow(session);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "Think", requestId: "b", configure: { thinkingLevel: "high", maxTurns: 3 } });
    hold.release(1);
    const items = await live.until((reached) => runEnds(reached) === 2);

    expect(
      items.map((item) => item.event.type).filter((type) => type.startsWith("run:") || type.startsWith("wrapup:")),
    ).toEqual(["run:start", "run:end", "wrapup:start", "wrapup:end", "run:start", "run:end"]);
    expect(users(items).map((user) => user.text)).toEqual(["Hold", "Think"]);
    expect(fold(items)).not.toHaveProperty("wrappingUp");
    const { thinkingLevel, maxTurns } = await session.settings();
    expect({ thinkingLevel, maxTurns }).toEqual({ thinkingLevel: "high", maxTurns: 3 });
    await expectEveryResumeFolds(session, items);
    await live.stop();
  });

  it("applies in one run the changes of the inputs it takes together, in the order submitted, under followUpMode all", async () => {
    const { hold, script, reasoning, instance } = reasoningSetup({ settings: { followUpMode: "all" } });
    script([holdCall(1), fauxAssistantMessage("Held."), fauxAssistantMessage("Both.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b", configure: { thinkingLevel: "low", maxTurns: 5 } });
    await session.submit({ text: "C", requestId: "c", configure: { thinkingLevel: "high" } });
    hold.release(1);
    const items = await readUntil(session, (_event, read) => runEnds(read) === 2);
    expect(users(items).map((user) => user.text)).toEqual(["Hold", "B", "C"]);
    expect(reasoning).toEqual([undefined, undefined, "high"]);
    const { thinkingLevel, maxTurns } = await session.settings();
    expect({ thinkingLevel, maxTurns }).toEqual({ thinkingLevel: "high", maxTurns: 5 });
  });

  it("applies under an app's onYield that decides with tasks or a continuation, which still run", async () => {
    const decided: string[] = [];
    const decider = defineTask<null, { phase: "decide" }, null>({
      name: "app.decide",
      version: 1,
      initial: () => ({ phase: "decide" }),
      phases: {
        async decide(_task, runtime, context) {
          decided.push("decided");
          await runtime.commit(async () => done, context);
        },
      },
      async abort(_task, runtime, context) {
        await runtime.commit(async () => done, context);
      },
    });
    let answers = 0;
    const deciding = defineExtension({
      name: "deciding",
      tasks: [decider],
      hooks: [
        hook(GenerationTask, {
          onYield: () => {
            answers += 1;
            return answers === 1
              ? { kind: "tasks", tasks: [hookTask(decider, null)] }
              : { kind: "continue", continue: "More." };
          },
        }),
      ],
    });
    const { hold, script, reasoning, instance } = reasoningSetup({ extensions: [deciding] });
    script([
      holdCall(1),
      fauxAssistantMessage("Held."),
      fauxAssistantMessage("Thought."),
      fauxAssistantMessage("More."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b", configure: { thinkingLevel: "medium" } });
    await session.submit({ text: "C", requestId: "c", configure: { thinkingLevel: "high" } });
    hold.release(1);
    const items = await readUntil(session, (_event, read) => runEnds(read) === 3);
    expect(users(items).map((user) => user.text)).toEqual(["Hold", "B", "C"]);
    expect(reasoning).toEqual([undefined, undefined, "medium", "high"]);
    expect(decided).toEqual(["decided"]);
  });

  it("applies at its run's answer when a failed run's boundary placed it under afterFailedRun continue, and is not lost", async () => {
    const { hold, script, reasoning, instance } = reasoningSetup({ settings: { afterFailedRun: "continue" } });
    script([holdCall(1), fauxAssistantMessage("Thought."), fauxAssistantMessage("Again.")]);
    const session = instance.session((await instance.createSession({ maxTurns: 1 })).id);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b", configure: { thinkingLevel: "high" } });
    hold.release(1);
    await readUntil(session, (_event, read) => runEnds(read) === 2);
    await session.submit({ text: "C", requestId: "c" });
    await readUntil(session, (_event, read) => runEnds(read) === 3);
    expect(reasoning).toEqual([undefined, undefined, "high"]);
    expect((await session.settings()).thinkingLevel).toBe("high");
  });

  it("applies in the commit of an ask that starts the run of an input a failed run left waiting", async () => {
    const { hold, script, reasoning, instance } = reasoningSetup({ deliverReply: async () => undefined });
    script([holdCall(1), fauxAssistantMessage("Thought."), fauxAssistantMessage("Answered.")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b", configure: { thinkingLevel: "high" } });
    hold.release(1);
    await readUntil(session, (_event, read) => runEnds(read) === 1);
    const replyTo = { scope: instance.scope, sessionId: id, toolCallId: "t-1", token: "token" };
    await session.submit({ text: "Ask", requestId: "ask", replyTo });
    await readUntil(session, (_event, read) => runEnds(read) === 3);
    expect(reasoning).toEqual([undefined, "high", "high"]);
  });

  it("applies in a continue's commit the change of an input a run that failed before any round took", async () => {
    const { hold, script, reasoning, instance } = reasoningSetup({
      settings: { afterFailedRun: "continue", retry: { enabled: false } },
    });
    script([holdCall(1), overloaded, fauxAssistantMessage("Continued.")]);
    const session = instance.session((await instance.createSession({ maxTurns: 1 })).id);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b", configure: { thinkingLevel: "high" } });
    hold.release(1);
    await readUntil(session, (_event, read) => runEnds(read) === 2);
    await session.continue({ requestId: "c" });
    await readUntil(session, (_event, read) => runEnds(read) === 3);
    expect(reasoning).toEqual([undefined, undefined, "high"]);
  });

  it("keeps a later input's change over that of an input a run that failed before any round took", async () => {
    const { hold, script, reasoning, instance } = reasoningSetup({
      settings: { afterFailedRun: "continue", retry: { enabled: false } },
    });
    script([holdCall(1), overloaded, fauxAssistantMessage("C."), fauxAssistantMessage("D.")]);
    const session = instance.session((await instance.createSession({ maxTurns: 1 })).id);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b", configure: { thinkingLevel: "high" } });
    hold.release(1);
    await readUntil(session, (_event, read) => runEnds(read) === 2);
    await session.submit({ text: "C", requestId: "c", configure: { thinkingLevel: "low" } });
    await readUntil(session, (_event, read) => runEnds(read) === 3);
    await session.submit({ text: "D", requestId: "d" });
    await readUntil(session, (_event, read) => runEnds(read) === 4);
    expect(reasoning).toEqual([undefined, undefined, "low", "low"]);
    expect((await session.settings()).thinkingLevel).toBe("low");
  });

  it("hands pi-durable an app's continuation through the task that applies a change its run took late", async () => {
    let answers = 0;
    const continuing = defineExtension({
      name: "continuing",
      hooks: [
        hook(GenerationTask, {
          onYield: () => {
            answers += 1;
            return answers === 1 ? { kind: "continue", continue: "More." } : undefined;
          },
        }),
      ],
    });
    const { hold, script, reasoning, instance } = reasoningSetup({
      settings: { afterFailedRun: "continue" },
      extensions: [continuing],
    });
    script([holdCall(1), fauxAssistantMessage("Thought."), fauxAssistantMessage("More.")]);
    const session = instance.session((await instance.createSession({ maxTurns: 1 })).id);
    await session.submit({ text: "Hold", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "B", requestId: "b", configure: { thinkingLevel: "high" } });
    hold.release(1);
    await readUntil(session, (event) => event.type === "assistant:end" && event.text === "More.");
    expect(reasoning).toEqual([undefined, undefined, "high"]);
  });
});

const overloaded = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" });

/** A runtime whose model reasons, so each request's thinking level shows in `reasoning`. */
function reasoningSetup(
  options: { settings?: HarnessSettings; extensions?: readonly Extension[]; deliverReply?: DeliverReply } = {},
) {
  const hold = holding();
  const agent = defineAgent({ kind: "steer", instructions: "You answer.", tools: [hold.tool] });
  const { faux, models, model } = fauxModels({ models: [{ id: "faux-reasoning", reasoning: true }] });
  const reasoning: (string | undefined)[] = [];
  const script = (steps: readonly FauxResponseStep[]) =>
    faux.setResponses(
      steps.map((step): FauxResponseStep => (context, streamOptions, state, used) => {
        reasoning.push(streamOptions?.reasoning);
        return typeof step === "function" ? step(context, streamOptions, state, used) : step;
      }),
    );
  const runtime = openRuntime({
    agents: [agent],
    host: memoryHost(),
    models,
    ports: {},
    defaultModel: model,
    ...(options.settings !== undefined && { settings: options.settings }),
    ...(options.extensions !== undefined && {
      extensionsFor: () => options.extensions!.map((extension) => ({ extension })),
    }),
    ...(options.deliverReply !== undefined && { deliverReply: options.deliverReply }),
  });
  return { hold, script, reasoning, instance: runtime.get(agent, "alice") };
}

const done = { status: "terminal" as const, outcome: { status: "completed" as const, result: null } };

describe("a steer", () => {
  it("in a run that then fails ends with it, and the next input starts a run", async () => {
    const { hold, faux, instance } = setup({ settings: { retry: { enabled: false } } });
    faux.setResponses([
      holdCall(1),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
      fauxAssistantMessage("Better now."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    const live = follow(session);

    await session.submit({ text: "Do it", requestId: "a" });
    await hold.started(1);
    const { submissionId } = await session.submit({ text: "Faster", requestId: "s", whenBusy: "steer" });
    await live.until((items) => queues(items).length === 1);
    expect(queues(live.items)).toEqual([[{ submissionId, text: "Faster", whenBusy: "steer" }]]);
    hold.release(1);
    await live.until((read) => runEnds(read) === 1);
    await session.submit({ text: "Again", requestId: "b" });
    const items = await live.until((read) => runEnds(read) === 2);

    expect(items.filter((item) => isRunEnd(item.event)).map((item) => item.event)).toEqual([
      { type: "run:end", reason: "error", code: "model_error", error: "overloaded" },
      { type: "run:end", reason: "done" },
    ]);
    expect(users(items).map(({ text, steer }) => ({ text, steer }))).toEqual([
      { text: "Do it", steer: undefined },
      { text: "Faster", steer: true },
      { text: "Again", steer: undefined },
    ]);
    const replayed = await readUntil(session, (_event, read) => runEnds(read) === 2);
    expect(fold(replayed)).toEqual(fold(items));
    await expectEveryResumeFolds(session, items);
    await live.stop();
  });
});

describe("the queue", () => {
  it("goes out whole whenever it changes, and an input withdrawn from it never runs", async () => {
    const { hold, faux, instance } = setup();
    faux.setResponses([holdCall(1), fauxAssistantMessage("First."), fauxAssistantMessage("Third.")]);
    const session = instance.session((await instance.createSession()).id);
    const live = follow(session);

    await session.submit({ text: "A", requestId: "a" });
    await hold.started(1);
    const b = await session.submit({ text: "B", requestId: "b" });
    const c = await session.submit({ text: "C", requestId: "c" });
    await live.until((items) => queues(items).length === 2);
    expect(fold(live.items).queued).toEqual([
      { submissionId: b.submissionId, text: "B", whenBusy: "queue" },
      { submissionId: c.submissionId, text: "C", whenBusy: "queue" },
    ]);

    expect(await session.withdraw(b.submissionId)).toEqual({
      outcome: "withdrawn",
      input: { submissionId: b.submissionId, text: "B", whenBusy: "queue" },
    });
    hold.release(1);
    const items = await live.until((read) => runEnds(read) === 2);

    const [onlyB, both, onlyC, none] = [
      [{ submissionId: b.submissionId, text: "B", whenBusy: "queue" }],
      [
        { submissionId: b.submissionId, text: "B", whenBusy: "queue" },
        { submissionId: c.submissionId, text: "C", whenBusy: "queue" },
      ],
      [{ submissionId: c.submissionId, text: "C", whenBusy: "queue" }],
      [],
    ];
    expect(queues(items)).toEqual([onlyB, both, onlyC, none]);
    expect(users(items).map((user) => user.text)).toEqual(["A", "C"]);
    expect(fold(items)).not.toHaveProperty("queued");
    await expectEveryResumeFolds(session, items);
    await live.stop();
  });
});

describe("a run with a steer, taken up by another process", () => {
  it("is the run of its first input: the stream that starts mid-run names that one", async () => {
    const place = memoryPlace();
    const hold = holding();
    const agent = defineAgent({ kind: "steer", instructions: "You answer.", tools: [hold.tool] });
    const first = fauxModels();
    const before = openRuntime({
      agents: [agent],
      host: durableMemoryHost(place),
      models: first.models,
      ports: {},
      defaultModel: first.model,
    });
    first.faux.setResponses([holdCall(1), holdCall(2)]);
    const instance = before.get(agent, "alice");
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Do it", requestId: "a" });
    await hold.started(1);
    await session.submit({ text: "This way", requestId: "s", whenBusy: "steer" });
    hold.release(1);
    await hold.started(2);
    await before.close();
    hold.release(2);

    const second = fauxModels();
    const answer = Promise.withResolvers<void>();
    second.faux.setResponses([answerAfter(answer.promise, "Done.")]);
    const runtime = openRuntime({
      agents: [agent],
      host: durableMemoryHost(place),
      models: second.models,
      ports: {},
      defaultModel: second.model,
    });
    const again = runtime.get(agent, "alice").session(id);
    const live = follow(again);
    await eventually(() => second.faux.state.callCount === 1);
    await live.until((items) => users(items).length === 2);
    answer.resolve();
    const items = await live.until((read) => runEnds(read) === 1);
    await live.stop();

    const start = Number(users(items)[0]!.messageId);
    const runs = new Set(items.flatMap((item) => decodeCursor(item.cursor)?.run ?? []));
    expect(runs).toEqual(new Set([start]));
    expect(users(items).map(({ text, steer }) => ({ text, steer }))).toEqual([
      { text: "Do it", steer: undefined },
      { text: "This way", steer: true },
    ]);
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
  });
});
