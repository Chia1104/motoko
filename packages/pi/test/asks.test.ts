// Each test expects what the core docs' "Deferred tools" says.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory, FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { StorageWrite } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import {
  defineAgent,
  defineDeferredTool,
  defineDelegate,
  InvalidRequestError,
  REPLY_DEADLINE_PASSED,
  ReplyNotPendingError,
  scopeKey,
  SessionNotFoundError,
} from "@chia1104/motoko-core";
import type { DeferredContext, DeliverReply, ReplyAddress } from "@chia1104/motoko-core";

import type { InstanceEvent, MotokoHost, PiRuntime, PiRuntimeOptions, InstanceReport } from "../src/index.ts";

import {
  asked,
  beforeCommits,
  callId,
  crashingHost,
  durableMemoryHost,
  eventually,
  expectEveryResumeFolds,
  fauxModels,
  fold,
  follow,
  held,
  isAsked,
  isRunEnd,
  memoryHost,
  memoryPlace,
  openRuntime,
  readUntil,
  toolItem,
} from "./helpers.ts";
import type { MemoryPlace } from "./helpers.ts";

interface Started {
  readonly question: string;
  readonly requestId: string;
  readonly replyTo: ReplyAddress;
  readonly sessionId: string;
  readonly toolCallId: string;
}

interface Ports {
  readonly started: Started[];
  readonly cancelled: Started[];
  onStart?: (context: DeferredContext<Ports>) => Promise<void>;
}

const record = ({ question }: { question: string }, context: DeferredContext<Ports>): Started => ({
  question,
  requestId: context.requestId,
  replyTo: context.replyTo,
  sessionId: context.sessionId,
  toolCallId: context.toolCallId,
});

const askSpec = {
  name: "ask",
  description: "Ask someone elsewhere",
  label: "Ask",
  tier: "ask",
  parameters: z.object({ question: z.string() }),
  async start(args: { question: string }, context: DeferredContext<Ports>) {
    context.ports.started.push(record(args, context));
    await context.ports.onStart?.(context);
  },
  async cancel(args: { question: string }, context: DeferredContext<Ports>) {
    context.ports.cancelled.push(record(args, context));
  },
};

const ask = defineDeferredTool(askSpec);

const asker = defineAgent<Ports>({ kind: "asker", instructions: "You ask others.", tools: [ask] });

const askCall = (question: string, id = "q-1") =>
  fauxAssistantMessage(fauxToolCall("ask", { question }, { id }), { stopReason: "toolUse" });

function script(faux: ReturnType<typeof fauxModels>["faux"], steps: FauxResponseStep[]) {
  const requests: Message[][] = [];
  const respond: FauxResponseFactory = async (request, options, state, model) => {
    requests.push([...request.messages]);
    const step = steps.shift();
    if (step === undefined) throw new Error("No response left");
    return typeof step === "function" ? step(request, options, state, model) : step;
  };
  faux.setResponses(Array.from({ length: 32 }, () => respond));
  return requests;
}

const resultOf = (requests: Message[][]) => requests.at(-1)?.at(-1);

function setup(options: { host?: MotokoHost; closeIdleAfterMs?: number; agents?: readonly (typeof asker)[] } = {}) {
  const models = fauxModels();
  const ports: Ports = { started: [], cancelled: [] };
  const runtime = openRuntime({
    agents: options.agents ?? [asker],
    host: options.host ?? memoryHost(),
    models: models.models,
    ports,
    defaultModel: models.model,
    ...(options.closeIdleAfterMs !== undefined && { closeIdleAfterMs: options.closeIdleAfterMs }),
  });
  return { faux: models.faux, ports, runtime, instance: runtime.get(options.agents?.[0] ?? asker, "alice") };
}

const replyTo = (instance: ReturnType<PiRuntime["get"]>, started: Started, text: string, isError?: boolean) =>
  instance.session(started.replyTo.sessionId).reply({
    toolCallId: started.replyTo.toolCallId,
    token: started.replyTo.token,
    text,
    ...(isError !== undefined && { isError }),
  });

describe("a deferred call", () => {
  it("folds the same view for a client resuming from any cursor, while it waits and once its reply came", async () => {
    const { faux, ports, instance } = setup();
    script(faux, [askCall("Why?"), fauxAssistantMessage("Bob says: because.")]);
    const session = instance.session((await instance.createSession()).id);
    const live = follow(session);
    await session.submit({ text: "Ask Bob why", requestId: "1" });
    const waiting = await live.until((items) => items.some((item) => item.event.type === "reply:wait"));
    await expectEveryResumeFolds(session, [...waiting]);
    await replyTo(instance, ports.started[0]!, "Because.");
    const items = await live.until((read) => read.some((item) => isRunEnd(item.event)));
    expect(toolItem(fold(items), "q-1")).not.toHaveProperty("replyBy");
    await expectEveryResumeFolds(session, items);
    await live.stop();
  });

  it("asks for approval before its work starts, when its tier is gated", async () => {
    const gated = defineAgent<Ports>({
      kind: "asker",
      instructions: "You ask others.",
      tools: [ask],
      policy: { requiresApproval: ["ask"] },
    });
    const { faux, ports, instance } = setup({ agents: [gated] });
    script(faux, [askCall("Why?"), fauxAssistantMessage("Done.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Ask", requestId: "1" });
    const [question] = asked(await readUntil(session, isAsked));
    expect(ports.started).toEqual([]);

    const approval = { toolCallId: question!.toolCallId, approved: true };
    await session.approve([approval]);
    const waiting = await readUntil(session, (event) => event.type === "reply:wait");
    expect(ports.started).toHaveLength(1);
    expect(fold(waiting)).toMatchObject({ status: "running", pendingApprovals: [] });
    expect(await session.approve([approval])).toEqual([
      { toolCallId: approval.toolCallId, outcome: "already_decided" },
    ]);
    await replyTo(instance, ports.started[0]!, "Because.");
    expect(toolItem(fold(await readUntil(session, isRunEnd)), "q-1")).toMatchObject({
      status: "ok",
      approval: { approved: true },
    });
  });

  it("starts no work once its run is aborted while its ports resolve", async () => {
    const { faux, models, model } = fauxModels();
    const ports: Ports = { started: [], cancelled: [] };
    const resolving = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const runtime = openRuntime({
      agents: [asker],
      host: memoryHost(),
      models,
      portsFor: async ({ signal }) => {
        signal.addEventListener("abort", () => gate.resolve(), { once: true });
        resolving.resolve();
        await gate.promise;
        return ports;
      },
      defaultModel: model,
    });
    script(faux, [askCall("Why?")]);
    const instance = runtime.get(asker, "alice");
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Ask Bob why", requestId: "1" });
    await resolving.promise;
    await session.abort();
    const items = await readUntil(session, isRunEnd);
    expect(items.at(-1)?.event).toMatchObject({ type: "run:end", reason: "aborted" });
    expect(ports.started).toEqual([]);
  });

  it("in a sub-agent's child session, is completed by a reply addressed to the child", async () => {
    const helper = defineAgent<Ports>({ kind: "helper", instructions: "You help by asking.", tools: [ask] });
    const lead = defineAgent<Ports>({
      kind: "asker",
      instructions: "You lead.",
      tools: [defineDelegate({ name: "delegate", description: "Hand a task over", tier: "delegate", agent: helper })],
    });
    const { faux, ports, instance } = setup({ agents: [lead] });
    const requests = script(faux, [
      fauxAssistantMessage(fauxToolCall("delegate", { task: "Ask Bob" }, { id: "d-1" }), { stopReason: "toolUse" }),
      askCall("Why?"),
      fauxAssistantMessage("Bob says because."),
      fauxAssistantMessage("The helper says Bob says because."),
    ]);
    const parent = instance.session((await instance.createSession()).id);
    await parent.submit({ text: "Find out", requestId: "1" });
    await eventually(() => ports.started.length === 1);
    const started = ports.started[0]!;
    expect(started.replyTo.sessionId).not.toBe(parent.id);
    const child = instance.session(started.replyTo.sessionId);
    await readUntil(child, (event) => event.type === "reply:wait");

    expect(await replyTo(instance, started, "Because.")).toEqual({ outcome: "applied" });
    expect(toolItem(fold(await readUntil(parent, isRunEnd)), "d-1")).toMatchObject({ status: "ok" });
    expect(resultOf(requests)).toMatchObject({ content: [{ type: "text", text: "Bob says because." }] });
    expect(toolItem(fold(await readUntil(child, isRunEnd)), "q-1")).toMatchObject({ status: "ok" });
  });
});

function holdingHost(place: MemoryPlace, holds: (writes: readonly StorageWrite[]) => boolean) {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  let held = false;
  const host = beforeCommits(place, async (writes) => {
    if (held || !holds(writes)) return;
    held = true;
    reach();
    await released;
  });
  return { host, reached, release };
}

const parksOnReply = (writes: readonly StorageWrite[]) =>
  writes.some(
    (write) =>
      write.type === "task" &&
      write.value.state.status === "sleeping" &&
      write.value.state.signals?.some((key) => key.signal === "runtime.reply") === true,
  );

describe("a deferred call cut off by a crash before it parks", () => {
  it("starts its work again with the same request ID and reply address, and takes the reply", async () => {
    const place = memoryPlace();
    const models = fauxModels();
    const ports: Ports = { started: [], cancelled: [] };
    const options = { agents: [asker], models: models.models, ports, defaultModel: models.model };
    const requests = script(models.faux, [askCall("Why?"), fauxAssistantMessage("Because, Bob says.")]);
    const runtime = openRuntime({ ...options, host: crashingHost(place, parksOnReply) });
    const first = runtime.get(asker, "alice");
    const sessionId = (await first.createSession()).id;
    await first.session(sessionId).submit({ text: "Ask", requestId: "1" });
    await eventually(() => first.state === "failed");
    await runtime.close();
    expect(ports.started).toHaveLength(1);

    const again = openRuntime({ ...options, host: durableMemoryHost(place) }).get(asker, "alice");
    await again.open();
    await readUntil(again.session(sessionId), (event) => event.type === "reply:wait");
    expect(ports.started).toHaveLength(2);
    expect(ports.started[1]).toEqual(ports.started[0]);
    expect(await replyTo(again, ports.started[1]!, "Because.")).toEqual({ outcome: "applied" });
    expect(toolItem(fold(await readUntil(again.session(sessionId), isRunEnd)), "q-1")).toMatchObject({ status: "ok" });
    expect(resultOf(requests)).toMatchObject({ content: [{ type: "text", text: "Because." }] });
  });
});

describe("a deferred call that waits across a restart", () => {
  it("is cancelled at an abort with the reply address and request ID its start got, which names it as its view does", async () => {
    const place = memoryPlace();
    const models = fauxModels();
    const ports: Ports = { started: [], cancelled: [] };
    const options = { agents: [asker], models: models.models, ports, defaultModel: models.model };
    script(models.faux, [askCall("One?"), askCall("Two?")]);
    const runtime = openRuntime({ ...options, host: durableMemoryHost(place) });
    const first = runtime.get(asker, "alice");
    const { id } = await first.createSession();
    await first.session(id).submit({ text: "Ask", requestId: "1" });
    await readUntil(first.session(id), (event) => event.type === "reply:wait");
    await replyTo(first, ports.started[0]!, "One.");
    await eventually(() => ports.started.length === 2);
    const { toolCallId } = ports.started[1]!;
    await readUntil(first.session(id), (event) => event.type === "reply:wait" && event.toolCallId === toolCallId);
    await runtime.close();

    const again = openRuntime({ ...options, host: durableMemoryHost(place) }).get(asker, "alice");
    const session = again.session(id);
    expect(await callId(session, "q-1")).toBe(toolCallId);
    await session.abort();
    expect(ports.started).toHaveLength(2);
    expect(ports.cancelled).toEqual([ports.started[1]]);
    expect(ports.cancelled[0]!.replyTo.toolCallId).toBe(toolCallId);
    expect(ports.started[0]!.toolCallId).not.toBe(toolCallId);
  });
});

const context = BACKGROUND_CONTEXT;

const responder = defineAgent<Ports>({ kind: "bob", instructions: "You are Bob, and you answer.", tools: [] });

type Role = "alice" | "bob";

function scripts(faux: ReturnType<typeof fauxModels>["faux"], steps: Record<Role, FauxResponseStep[]>) {
  const requests: Record<Role, Message[][]> = { alice: [], bob: [] };
  const respond: FauxResponseFactory = async (request, options, state, model) => {
    const role: Role = JSON.stringify(request.messages).includes(responder.instructions) ? "bob" : "alice";
    requests[role].push([...request.messages]);
    const step = steps[role].shift();
    if (step === undefined) throw new Error(`No ${role} response left`);
    return typeof step === "function" ? step(request, options, state, model) : step;
  };
  faux.setResponses(Array.from({ length: 32 }, () => respond));
  return requests;
}

interface AskOptions {
  readonly place?: MemoryPlace;
  readonly host?: MotokoHost;
  readonly failures?: number;
  readonly closeIdleAfterMs?: number;
  readonly wrapDeliver?: (deliver: DeliverReply) => DeliverReply;
  readonly replyRetry?: PiRuntimeOptions<Ports>["replyRetry"];
}

async function askSetup(options: AskOptions = {}) {
  const place = options.place ?? memoryPlace();
  const models = fauxModels();
  const ports: Ports = { started: [], cancelled: [] };
  const deliveries: string[] = [];
  const reports: InstanceReport[] = [];
  const heard: InstanceEvent[] = [];
  let failures = options.failures ?? 0;
  const deliverReply: DeliverReply = async ({ to, text, isError }) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("Alice's home cannot be reached");
    }
    try {
      const session = runtime.get(to.scope.kind, to.scope.name).session(to.sessionId);
      deliveries.push((await session.reply({ toolCallId: to.toolCallId, token: to.token, text, isError })).outcome);
    } catch (error) {
      if (!(error instanceof ReplyNotPendingError || error instanceof SessionNotFoundError)) throw error;
      deliveries.push("refused");
    }
  };
  const runtime = openRuntime({
    agents: [asker, responder],
    host: options.host ?? durableMemoryHost(place),
    models: models.models,
    ports,
    defaultModel: models.model,
    deliverReply: options.wrapDeliver?.(deliverReply) ?? deliverReply,
    onReport: (report) => reports.push(report),
    onEvent: (event) => void heard.push(event),
    ...(options.closeIdleAfterMs !== undefined && { closeIdleAfterMs: options.closeIdleAfterMs }),
    replyRetry: options.replyRetry ?? { firstMs: 5, maxMs: 20 },
  });
  const bobs = (await runtime.get(responder, "bob").createSession()).id;
  ports.onStart = async ({ requestId, replyTo }) => {
    const { question } = ports.started.at(-1)!;
    await runtime.get(responder, "bob").session(bobs).submit({ text: question, requestId, replyTo });
  };
  const alice = runtime.get(asker, "alice");
  const session = alice.session((await alice.createSession()).id);
  return { faux: models.faux, place, ports, deliveries, reports, heard, runtime, alice, session, bobs };
}

const replyFailures = (reports: readonly InstanceReport[]) =>
  reports.flatMap((report) => (report.source === "runtime" && report.kind === "reply_failed" ? [report] : []));

async function bobStored(place: MemoryPlace) {
  const storage = place.storages.get(scopeKey({ kind: responder.kind, name: "bob" }))!;
  const tasks = (await storage.scanTasks({ kind: "runtime.ask" }, 100, undefined, context)).items;
  const submissions = (await storage.scanSubmissions({}, 100, undefined, context)).items;
  return { couriers: tasks.map((task) => task.state.status), submissions: submissions.length };
}

async function courierDone(place: MemoryPlace) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const stored = await bobStored(place);
    if (stored.couriers.every((status) => status === "terminal") || Date.now() > deadline) return stored;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const toAlice: ReplyAddress = {
  scope: { kind: "asker", name: "alice" },
  sessionId: "1",
  toolCallId: "q-1",
  token: "t",
};

describe("an ask", () => {
  it("is a plain retry of a request first submitted without a reply address, and asks nothing", async () => {
    const { faux, place, reports, runtime: both, bobs } = await askSetup();
    scripts(faux, { alice: [], bob: [fauxAssistantMessage("Hello."), fauxAssistantMessage("Unused.")] });
    const bob = both.get(responder, "bob").session(bobs);
    const first = await bob.submit({ text: "Hi", requestId: "r-1" });
    expect(await bob.submit({ text: "Hi", requestId: "r-1", replyTo: toAlice })).toEqual({
      submissionId: first.submissionId,
    });
    await readUntil(bob, isRunEnd);
    expect(await bobStored(place)).toEqual({ couriers: [], submissions: 1 });
    expect(replyFailures(reports)).toEqual([]);
  });

  it("reopens the asking instance, closed or closed for idleness while it waits, to complete its call", async () => {
    const { runtime, faux, ports, deliveries, session, alice } = await askSetup({ closeIdleAfterMs: 100 });
    const first = held("One.");
    const second = held("Two.");
    const requests = scripts(faux, {
      alice: [
        askCall("One?", "q-1"),
        fauxAssistantMessage("Got one."),
        askCall("Two?", "q-2"),
        fauxAssistantMessage("Got two."),
      ],
      bob: [first.step, second.step],
    });
    await session.submit({ text: "Ask one", requestId: "1" });
    await first.started;
    await alice.close();
    first.release();
    await eventually(() => deliveries.length === 1);
    expect(deliveries).toEqual(["applied"]);
    const again = runtime.get(asker, "alice").session(session.id);
    await readUntil(again, isRunEnd);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "One." }] });

    await again.submit({ text: "Ask two", requestId: "2" });
    await second.started;
    await eventually(() => runtime.get(asker, "alice").state === "dormant");
    second.release();
    await eventually(() => deliveries.length === 2);
    expect(deliveries).toEqual(["applied", "applied"]);
    await readUntil(again, (_event, items) => items.filter((item) => isRunEnd(item.event)).length === 2);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "Two." }] });
    expect(ports.started).toHaveLength(2);
  });

  it("is retried until a delivery goes through, with each failure reported", async () => {
    const { faux, deliveries, reports, session, alice } = await askSetup({ failures: 2 });
    const requests = scripts(faux, {
      alice: [askCall("Why?"), fauxAssistantMessage("Done.")],
      bob: [fauxAssistantMessage("Because.")],
    });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await readUntil(session, isRunEnd);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "Because." }] });
    expect(deliveries).toEqual(["applied"]);
    const failed = replyFailures(reports);
    const toolCallId = await callId(session, "q-1");
    expect(failed).toEqual(
      [1, 2].map((attempt) => ({
        source: "runtime",
        scope: { kind: "bob", name: "bob" },
        kind: "reply_failed",
        sessionId: expect.any(String),
        requestId: expect.any(String),
        to: { scope: alice.scope, sessionId: session.id, toolCallId },
        attempt,
        gaveUp: false,
        error: new Error("Alice's home cannot be reached"),
      })),
    );
  });

  it("is delivered once its asked instance reopens, when a close cut a delivery off", async () => {
    const { promise: cutting, resolve: cut } = Promise.withResolvers<void>();
    let stalls = 1;
    const {
      faux,
      place,
      deliveries,
      reports,
      session,
      runtime: both,
    } = await askSetup({
      wrapDeliver: (deliver) => async (reply, signal) => {
        if (stalls === 0) return deliver(reply, signal);
        stalls -= 1;
        cut();
        await new Promise<never>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("closed mid-delivery")), { once: true }),
        );
      },
    });
    const requests = scripts(faux, {
      alice: [askCall("Why?"), fauxAssistantMessage("Done.")],
      bob: [fauxAssistantMessage("Because.")],
    });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await cutting;
    await both.get(responder, "bob").close();
    await both.get(responder, "bob").open();
    await readUntil(session, isRunEnd);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "Because." }] });
    expect(deliveries).toEqual(["applied"]);
    expect(replyFailures(reports)).toEqual([]);
    expect(await courierDone(place)).toEqual({ couriers: ["terminal"], submissions: 1 });
  });

  it("gives up once giveUpMs passed since its first delivery, says so, and tries no more", async () => {
    const { faux, deliveries, reports, session } = await askSetup({
      failures: Number.POSITIVE_INFINITY,
      replyRetry: { firstMs: 5, maxMs: 5, giveUpMs: 60 },
    });
    scripts(faux, { alice: [askCall("Why?")], bob: [fauxAssistantMessage("Because.")] });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await eventually(() => replyFailures(reports).some((failure) => failure.gaveUp));
    const failed = replyFailures(reports);
    expect(failed.length).toBeGreaterThan(1);
    expect(failed.filter((failure) => failure.gaveUp)).toHaveLength(1);
    expect(failed.at(-1)).toMatchObject({ gaveUp: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(replyFailures(reports)).toHaveLength(failed.length);
    expect(deliveries).toEqual([]);
  });

  it("gives up once its next delivery would come later than giveUpMs after its first", async () => {
    const { faux, deliveries, reports, session } = await askSetup({
      failures: Number.POSITIVE_INFINITY,
      replyRetry: { firstMs: 60_000, giveUpMs: 500 },
    });
    scripts(faux, { alice: [askCall("Why?")], bob: [fauxAssistantMessage("Because.")] });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await eventually(() => replyFailures(reports).some((failure) => failure.gaveUp));
    expect(replyFailures(reports)).toMatchObject([{ attempt: 1, gaveUp: true }]);
    expect(deliveries).toEqual([]);
  });

  it("gives up without trying when its next delivery runs later than giveUpMs after its first", async () => {
    const place = memoryPlace();
    // An alarm that never fires, so the closed instance resumes its courier only once it is opened again.
    const host: MotokoHost = { ...durableMemoryHost(place), wake: { kind: "alarm", arm: async () => undefined } };
    const {
      faux,
      deliveries,
      reports,
      session,
      runtime: both,
    } = await askSetup({
      place,
      host,
      failures: Number.POSITIVE_INFINITY,
      replyRetry: { firstMs: 300, giveUpMs: 500 },
    });
    scripts(faux, { alice: [askCall("Why?")], bob: [fauxAssistantMessage("Because.")] });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await eventually(() => replyFailures(reports).length === 1);
    await both.get(responder, "bob").close();
    await new Promise((resolve) => setTimeout(resolve, 700));
    await both.get(responder, "bob").open();
    await eventually(() => replyFailures(reports).some((failure) => failure.gaveUp));
    expect(replyFailures(reports)).toMatchObject([
      { attempt: 1, gaveUp: false },
      { attempt: 1, gaveUp: true, error: expect.objectContaining({ message: REPLY_DEADLINE_PASSED }) },
    ]);
    expect(deliveries).toEqual([]);
  });

  it("is told its asker stopped waiting: the asker's cancel runs, the reply is refused, and the courier ends", async () => {
    const { faux, place, ports, deliveries, reports, session } = await askSetup();
    const answer = held("Too late.");
    scripts(faux, { alice: [askCall("Why?")], bob: [answer.step] });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await answer.started;
    await session.abort();
    expect(ports.cancelled).toEqual(ports.started);

    answer.release();
    await eventually(() => deliveries.length === 1);
    expect(deliveries).toEqual(["refused"]);
    expect(replyFailures(reports)).toEqual([]);
    expect(await courierDone(place)).toEqual({ couriers: ["terminal"], submissions: 1 });
  });

  it("sends nothing once its asked session is deleted: the courier is aborted, and the asker still waits", async () => {
    const { faux, place, deliveries, reports, session, runtime: both, bobs } = await askSetup();
    const answer = held("never read");
    scripts(faux, { alice: [askCall("Why?")], bob: [answer.step] });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await answer.started;
    await both.get(responder, "bob").session(bobs).delete();

    expect(await courierDone(place)).toEqual({ couriers: ["terminal"], submissions: 1 });
    const storage = place.storages.get(scopeKey({ kind: responder.kind, name: "bob" }))!;
    const [courier] = (await storage.scanTasks({ kind: "runtime.ask" }, 1, undefined, context)).items;
    expect(courier?.state).toMatchObject({ status: "terminal", outcome: { status: "aborted" } });
    expect(deliveries).toEqual([]);
    expect(replyFailures(reports)).toEqual([]);
    expect(toolItem(fold(await readUntil(session, (event) => event.type === "reply:wait")), "q-1")).toMatchObject({
      status: "awaiting_reply",
    });
  });

  it("is refused without deliverReply as an invalid request", async () => {
    const { instance } = setup();
    const session = instance.session((await instance.createSession()).id);
    const asked = { text: "Hi", requestId: "1", replyTo: toAlice };
    await expect(session.submit(asked)).rejects.toBeInstanceOf(InvalidRequestError);
    for await (const { event } of session.events({ live: false })) expect.unreachable(event.type);
  });
});

const submitsAsk = (writes: readonly StorageWrite[]) =>
  writes.some((write) => write.type === "submission" && write.value.requestId?.startsWith("deferred:") === true);

const makesCourier = (writes: readonly StorageWrite[]) =>
  writes.some((write) => write.type === "task" && write.value.kind === "runtime.ask");

async function parkWithoutAsking({ ports, session, runtime: both, bobs }: Awaited<ReturnType<typeof askSetup>>) {
  let deferred: DeferredContext<Ports> | undefined;
  ports.onStart = async (context) => {
    deferred = context;
  };
  await session.submit({ text: "Ask Bob", requestId: "1" });
  await readUntil(session, (event) => event.type === "reply:wait");
  const { requestId, replyTo } = deferred!;
  return () => both.get(responder, "bob").session(bobs).submit({ text: "Why?", requestId, replyTo });
}

describe("an ask cut off by a crash", () => {
  it("before the asking call parks starts its work again by the same request ID, and Bob holds one submission", async () => {
    const place = memoryPlace();
    const answer = held("Because.");
    const {
      runtime,
      faux,
      ports,
      deliveries,
      session,
      alice: first,
    } = await askSetup({
      place,
      host: crashingHost(place, parksOnReply),
    });
    const requests = scripts(faux, { alice: [askCall("Why?"), fauxAssistantMessage("Done.")], bob: [answer.step] });
    await session.submit({ text: "Ask Bob", requestId: "1" });
    await eventually(() => first.state === "failed");
    expect(ports.started).toHaveLength(1);

    const alice = runtime.get(asker, "alice");
    await alice.open();
    await eventually(() => ports.started.length === 2);
    expect(ports.started[1]).toEqual(ports.started[0]);
    answer.release();
    await readUntil(alice.session(session.id), isRunEnd);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "Because." }] });
    expect(deliveries).toEqual(["applied"]);
    expect((await bobStored(place)).submissions).toBe(1);
  });

  it("between its courier and its submission is submitted by the courier, heard and its reply delivered", async () => {
    const place = memoryPlace();
    const setup = await askSetup({ place, host: crashingHost(place, submitsAsk) });
    const { faux, deliveries, heard, session, runtime: both, bobs } = setup;
    const requests = scripts(faux, {
      alice: [askCall("Why?"), fauxAssistantMessage("Done.")],
      bob: [fauxAssistantMessage("Because.")],
    });
    const askBob = await parkWithoutAsking(setup);
    const bob = both.get(responder, "bob");
    await expect(askBob()).rejects.toThrow("The process died");
    await eventually(() => bob.state === "failed");
    expect((await bobStored(place)).submissions).toBe(0);

    await both.get(responder, "bob").open();
    await readUntil(session, isRunEnd);
    const ofBob = heard.filter(({ scope, sessionId }) => scope.name === "bob" && sessionId === bobs);
    expect(ofBob.map(({ event }) => event.type).filter((type) => type.startsWith("run:"))).toEqual([
      "run:start",
      "run:end",
    ]);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "Because." }] });
    expect(deliveries).toEqual(["applied"]);
    expect(await courierDone(place)).toEqual({ couriers: ["terminal"], submissions: 1 });
  });
});

// pi-durable runs a Session's commits one at a time in the order they come, and returns their outcomes in that order.
describe("an ask retried while it is under way", () => {
  it("is one ask for a retry that comes between the first try's courier and its submission", async () => {
    const place = memoryPlace();
    const hold = holdingHost(place, makesCourier);
    const setup = await askSetup({ place, host: hold.host });
    const requests = scripts(setup.faux, {
      alice: [askCall("Why?"), fauxAssistantMessage("Done.")],
      bob: [fauxAssistantMessage("Because.")],
    });
    const askBob = await parkWithoutAsking(setup);
    const first = askBob();
    const retry = askBob();
    await hold.reached;
    hold.release();
    expect(await retry).toEqual(await first);
    await readUntil(setup.session, isRunEnd);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "Because." }] });
    expect(setup.deliveries).toEqual(["applied"]);
    expect(replyFailures(setup.reports)).toEqual([]);
    expect(await courierDone(place)).toEqual({ couriers: ["terminal"], submissions: 1 });
  });

  it("is one ask for retries that come once the courier submitted it itself", async () => {
    const place = memoryPlace();
    const answer = held("Because.");
    const setup = await askSetup({ place, host: crashingHost(place, submitsAsk) });
    const requests = scripts(setup.faux, {
      alice: [askCall("Why?"), fauxAssistantMessage("Done.")],
      bob: [answer.step],
    });
    const askBob = await parkWithoutAsking(setup);
    const bob = setup.runtime.get(responder, "bob");
    await expect(askBob()).rejects.toThrow("The process died");
    await eventually(() => bob.state === "failed");
    await setup.runtime.get(responder, "bob").open();
    await answer.started;

    const [one, two] = await Promise.all([askBob(), askBob()]);
    expect(two).toEqual(one);
    answer.release();
    await readUntil(setup.session, isRunEnd);
    expect(resultOf(requests.alice)).toMatchObject({ content: [{ type: "text", text: "Because." }] });
    expect(setup.deliveries).toEqual(["applied"]);
    expect(replyFailures(setup.reports)).toEqual([]);
    expect(await courierDone(place)).toEqual({ couriers: ["terminal"], submissions: 1 });
  });
});
