import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep, RegisterFauxProviderOptions } from "@earendil-works/pi-ai/providers/faux";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { MotokoSession, StorageScope, ToolContext } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import type { PiRuntimeOptions } from "../src/index.ts";

import {
  callId,
  committedOnly,
  eventually,
  expectEveryResumeFolds,
  fauxModels,
  fold,
  follow,
  heldStreams,
  isRunEnd,
  memoryHost,
  openRuntime,
  readUntil,
  runEnds,
} from "./helpers.ts";

interface Ports {
  readonly notes: Map<string, string>;
  readonly deleted: string[];
}

const lookup = defineTool({
  name: "lookup",
  description: "Look up a note",
  tier: "read",
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<Ports>) {
    return { text: `note ${key}: ${ports.notes.get(key) ?? "missing"}`, details: { key } };
  },
});

const remove = defineTool({
  name: "remove",
  description: "Delete a note",
  tier: "write",
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<Ports>) {
    ports.deleted.push(key);
    ports.notes.delete(key);
    return { text: `deleted ${key}` };
  },
});

const wait = defineTool({
  name: "wait",
  description: "Wait until stopped",
  tier: "read",
  parameters: z.object({}),
  async execute(_args, { signal }) {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("stopped");
  },
});

const notesAgent = defineAgent<Ports>({
  kind: "notes",
  instructions: "You keep notes.",
  tools: [lookup, remove, wait],
  policy: { requiresApproval: ["write"] },
});

function setup(options: { faux?: RegisterFauxProviderOptions; settings?: PiRuntimeOptions<Ports>["settings"] } = {}) {
  const { faux, models, model } = fauxModels(options.faux);
  const ports: Ports = { notes: new Map([["a", "apples"]]), deleted: [] };
  const runtime = openRuntime({
    agents: [notesAgent],
    host: memoryHost(),
    models,
    ports,
    defaultModel: model,
    ...(options.settings && { settings: options.settings }),
  });
  const instance = runtime.get(notesAgent, "alice");
  return { faux, ports, instance };
}

describe("tool calls", () => {
  it("returns invalid arguments to the model as an error", async () => {
    // pi coerces what it can, such as a number for a string. It cannot coerce a missing required key.
    const { faux, instance } = setup();
    let sawResult: unknown;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("lookup", {}, { id: "bad" }), { stopReason: "toolUse" }),
      (context) => {
        sawResult = context.messages.at(-1);
        return fauxAssistantMessage("Sorry.");
      },
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "x", requestId: "x" });
    const items = await readUntil(session, isRunEnd);
    expect(sawResult).toMatchObject({ role: "toolResult", isError: true });
    expect(items.find((item) => item.event.type === "tool:end")?.event).toMatchObject({ status: "error" });
  });

  it("decides several waiting calls in one batch", async () => {
    const { faux, instance, ports } = setup();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("remove", { key: "a" }, { id: "rm-1" }),
          fauxToolCall("remove", { key: "b" }, { id: "rm-2" }),
          fauxToolCall("remove", { key: "c" }, { id: "rm-3" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Deleted a and c."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Delete a, b and c", requestId: "d" });
    await readUntil(
      session,
      (_event, items) => items.filter((item) => item.event.type === "approval:request").length === 3,
    );
    const ids = await Promise.all(["rm-1", "rm-2", "rm-3"].map((given) => callId(session, given)));
    const [a, b, c] = ids as [string, string, string];
    expect(
      await session.approve([
        { toolCallId: a, approved: true },
        { toolCallId: b, approved: false },
        { toolCallId: c, approved: true },
      ]),
    ).toEqual(ids.map((toolCallId) => ({ toolCallId, outcome: "applied" })));
    const { items } = foldEvents((await readUntil(session, isRunEnd)).map((item) => item.event));
    expect(items.flatMap((item) => (item.kind === "tool" ? [item.approval?.approved] : []))).toEqual([
      true,
      false,
      true,
    ]);
    expect(ports.deleted.toSorted()).toEqual(["a", "c"]);
  });
});

describe("reconnecting with a cursor", () => {
  it("resumes exactly within the process, also while the run goes on", async () => {
    const { faux, instance } = setup();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-3" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Removed."),
      fauxAssistantMessage("Second answer."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const always = follow(session);
    const dropping = follow(session);
    await eventually(() => heldStreams(instance).readers === 2);
    await session.submit({ text: "Delete", requestId: "c1" });
    await dropping.until((items) => items.some((item) => item.event.type === "approval:request"));
    await dropping.stop();
    const cursor = dropping.items.at(-1)!.cursor;

    await session.approve([{ toolCallId: await callId(session, "rm-3"), approved: true }]);
    const back = follow(session, cursor);
    await back.until((items) => runEnds(items) === 1);
    await session.submit({ text: "Again", requestId: "c2" });
    await always.until((items) => runEnds(items) === 2);
    await back.until((items) => runEnds(items) === 2);
    await Promise.all([always.stop(), back.stop()]);

    expect([...dropping.items, ...back.items]).toEqual(always.items);
    expect(new Set(always.items.map((item) => item.cursor)).size).toBe(always.items.length);
    const after: MotokoEvent[] = [];
    for await (const { event } of session.events({ from: always.items.at(-1)!.cursor, live: false })) after.push(event);
    expect(after).toEqual([{ type: "queue", items: [] }, { type: "compaction:end" }, { type: "wrapup:end" }]);
  });

  it("carries on from committed state once its run has left the log, without a full replay", async () => {
    const { faux, instance } = setup();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-4" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Removed."),
      fauxAssistantMessage("Second answer."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const always = follow(session);
    const dropping = follow(session);
    await eventually(() => heldStreams(instance).readers === 2);
    await session.submit({ text: "Delete", requestId: "c1" });
    await dropping.until((items) => items.some((item) => item.event.type === "approval:request"));
    await dropping.stop();
    const cursor = dropping.items.at(-1)!.cursor;
    await session.approve([{ toolCallId: await callId(session, "rm-4"), approved: true }]);
    await always.until((items) => runEnds(items) === 1);
    await session.submit({ text: "Again", requestId: "c2" });
    await always.until((items) => runEnds(items) === 2);
    await always.stop();

    const back = await readUntil(session, (_event, items) => runEnds(items) === 2, { from: cursor });
    const events = back.map((item) => item.event);
    expect(events.some((event) => event.type === "stream:reset")).toBe(false);
    expect(events.filter((event) => event.type === "user").map((event) => event.type === "user" && event.text)).toEqual(
      ["Again"],
    );
    expect(fold([...dropping.items, ...back])).toEqual(fold(always.items));
  });
});

describe("resuming from committed state", () => {
  it("folds a cut while a tool runs into the view of a client connected all along", async () => {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: progress, resolve: progressed } = Promise.withResolvers<void>();
    const job = defineTool({
      name: "job",
      description: "A long job",
      tier: "read",
      parameters: z.object({}),
      async execute(_args, { output, update }) {
        output("step 1\n");
        await update({ step: 1 });
        progressed();
        await released;
        return { text: "job done", details: { step: 2 } };
      },
    });
    const agent = defineAgent({ kind: "jobs", instructions: "Work.", tools: [job] });
    const { faux, models, model } = fauxModels();
    const runtime = openRuntime({ agents: [agent], host: memoryHost(), models, ports: {}, defaultModel: model });
    const jobs = runtime.get(agent, "j");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("job", {}, { id: "j-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("All done."),
    ]);
    const { id } = await jobs.createSession();
    const session = jobs.session(id);
    const always = follow(session);
    const dropping = follow(session);
    await eventually(() => heldStreams(jobs).readers === 2);
    await session.submit({ text: "Run the job", requestId: "j" });
    await dropping.until((items) => items.some((item) => item.event.type === "tool:start"));
    await dropping.stop();
    const cursor = committedOnly(dropping.items.at(-1)!.cursor);
    await progress;
    // Progress is committed on a throttle, so wait until the connected client has it.
    await always.until((items) =>
      items.some((item) => item.event.type === "tool:update" && item.event.details !== undefined),
    );

    const back = follow(session, cursor);
    await eventually(() => back.items.some((item) => item.event.type === "tool:update"));
    const mid = fold([...dropping.items, ...back.items]);
    expect(mid).toEqual(fold(always.items));
    expect(mid.items.find((item) => item.kind === "tool")).toMatchObject({
      status: "running",
      progress: "step 1\n",
      details: { step: 1 },
    });
    expect(back.items.some((item) => item.event.type === "user")).toBe(false);

    release();
    await always.until((items) => runEnds(items) === 1);
    await back.until((items) => runEnds(items) === 1);
    await Promise.all([always.stop(), back.stop()]);
    const done = fold([...dropping.items, ...back.items]);
    expect(done).toEqual(fold(always.items));
    const tool = done.items.find((item) => item.kind === "tool");
    expect(tool).toMatchObject({ status: "ok", details: { step: 2 } });
    expect(tool).not.toHaveProperty("progress");
  });
});

describe("resuming at any cursor", () => {
  type Follower = ReturnType<typeof follow>;
  const resumes = (session: MotokoSession, live: Follower) => expectEveryResumeFolds(session, live.items);
  const parked = async (session: MotokoSession, live: Follower) => {
    await live.until((items) => items.some((item) => item.event.type === "approval:request"));
    await resumes(session, live);
    const cursor = committedOnly(live.items.at(-1)!.cursor);
    const pending = await readUntil(session, (event) => event.type === "approval:request", { from: cursor });
    expect(fold(pending).pendingApprovals).toEqual([await callId(session, "rm-1")]);
  };
  it.each<{
    name: string;
    responses: FauxResponseStep[];
    run: (session: MotokoSession, live: Follower) => Promise<void>;
  }>([
    {
      name: "a tool call",
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { key: "a" }, { id: "call-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Found it."),
      ],
      run: async (session) => {
        await session.submit({ text: "What is a?", requestId: "1" });
      },
    },
    {
      name: "a parked call approved",
      responses: [
        fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Removed."),
      ],
      run: async (session, live) => {
        await session.submit({ text: "Delete a", requestId: "1" });
        await parked(session, live);
        await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
      },
    },
    {
      name: "a parked call declined",
      responses: [
        fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Kept."),
      ],
      run: async (session, live) => {
        await session.submit({ text: "Delete a", requestId: "1" });
        await parked(session, live);
        await session.approve([
          { toolCallId: await callId(session, "rm-1"), approved: false, comment: "Keep the apples." },
        ]);
      },
    },
    {
      name: "a retry",
      responses: [
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
        fauxAssistantMessage("Recovered."),
      ],
      run: async (session) => {
        await session.submit({ text: "Hi", requestId: "1" });
      },
    },
    {
      name: "an aborted run",
      responses: [fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w-1" }), { stopReason: "toolUse" })],
      run: async (session, live) => {
        await session.submit({ text: "Wait", requestId: "1" });
        await live.until((items) => items.some((item) => item.event.type === "tool:start"));
        await resumes(session, live);
        await session.abort();
      },
    },
  ])("folds into the connected view, through $name and a second submit", async ({ responses, run }) => {
    const { faux, instance } = setup({
      faux: { tokensPerSecond: 50, tokenSize: { min: 2, max: 2 } },
      settings: { progress: { partialIntervalMs: 5 }, retry: { baseDelayMs: 20 } },
    });
    faux.setResponses([...responses, fauxAssistantMessage("Still here.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const live = follow(session);
    await eventually(() => heldStreams(instance).readers === 1);
    await run(session, live);
    await live.until((items) => runEnds(items) === 1);
    await session.submit({ text: "And now?", requestId: "2" });
    await live.until((items) => runEnds(items) === 2);

    await resumes(session, live);
    await live.stop();
  });
});

describe("a run that ended without an answer, then another run", () => {
  it("ends the same way for a client connected all along, a late one, and one resuming at any cursor", async () => {
    const { faux, models, model } = fauxModels();
    const agent = defineAgent({ kind: "flaky", instructions: "Answer.", tools: [] });
    let calls = 0;
    const runtime = openRuntime({
      agents: [agent],
      host: memoryHost(),
      models: () => {
        calls += 1;
        if (calls === 2) throw new Error("models down");
        return models;
      },
      ports: {},
      defaultModel: model,
    });
    faux.setResponses([fauxAssistantMessage("Back.")]);
    const instance = runtime.get(agent, "f");
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const always = follow(session);
    await eventually(() => heldStreams(instance).readers === 1);
    await session.submit({ text: "First", requestId: "1" });
    await always.until((items) => runEnds(items) === 1);
    await session.submit({ text: "Second", requestId: "2" });
    await always.until((items) => runEnds(items) === 2);
    expect(always.items.find((item) => isRunEnd(item.event))?.event).toEqual({
      type: "run:end",
      reason: "error",
      code: "faulted",
      error: "models down",
    });

    // pi-durable's `pi.live` keeps only the newest run's failure. The inputs' settlements keep each run's failure.
    const late = await readUntil(session, (_event, items) => runEnds(items) === 2);
    expect(fold(late)).toEqual(fold(always.items));
    await expectEveryResumeFolds(session, always.items);
    await always.stop();
  });
});

describe("bounded memory", () => {
  it("holds nothing for a session with no reader and no run, and only the current run otherwise", async () => {
    const { faux, instance } = setup();
    faux.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two."), fauxAssistantMessage("Three.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    expect(heldStreams(instance)).toEqual({ sessions: 0, events: 0, readers: 0 });

    await session.submit({ text: "1", requestId: "1" });
    expect(heldStreams(instance).sessions).toBe(1);
    await eventually(() => heldStreams(instance).sessions === 0);
    expect(heldStreams(instance)).toEqual({ sessions: 0, events: 0, readers: 0 });

    const reader = follow(session);
    await reader.until((items) => runEnds(items) === 1);
    await session.submit({ text: "2", requestId: "2" });
    await reader.until((items) => runEnds(items) === 2);
    await session.submit({ text: "3", requestId: "3" });
    await reader.until((items) => runEnds(items) === 3);
    const lastRun = reader.items.slice(reader.items.findLastIndex((item) => item.event.type === "run:start"));
    expect(heldStreams(instance)).toEqual({ sessions: 1, events: lastRun.length, readers: 1 });

    await reader.stop();
    expect(heldStreams(instance)).toEqual({ sessions: 0, events: 0, readers: 0 });
  });
});

type Telemetry = NonNullable<HarnessOptions["telemetry"]>;
type TelemetrySpan = Parameters<Parameters<Telemetry["startSpan"]>[1]>[0];

function recordingTelemetry(names: string[]): Telemetry {
  const telemetry: Telemetry = {
    async startSpan(options, callback) {
      names.push(options.name);
      const span: TelemetrySpan = {
        ...telemetry,
        addLink: () => undefined,
        addEvent: () => undefined,
        setAttributes: () => undefined,
        setStatus: () => undefined,
      };
      return callback(span);
    },
  };
  return telemetry;
}

describe("telemetry", () => {
  it("hands each instance the telemetry `telemetryFor` gives its scope, which receives pi-durable's spans", async () => {
    const { faux, models, model } = fauxModels();
    const scopes: StorageScope[] = [];
    const spans = new Map<string, string[]>();
    const runtime = openRuntime({
      agents: [notesAgent],
      host: memoryHost(),
      models,
      ports: { notes: new Map(), deleted: [] },
      defaultModel: model,
      telemetryFor: (scope) => {
        scopes.push(scope);
        const names: string[] = [];
        spans.set(scope.name, names);
        return recordingTelemetry(names);
      },
    });
    const alice = runtime.get(notesAgent, "alice");
    const bob = runtime.get(notesAgent, "bob");
    const aliceSession = alice.session((await alice.createSession()).id);
    const bobSession = bob.session((await bob.createSession()).id);
    expect(scopes).toEqual([
      { kind: "notes", name: "alice" },
      { kind: "notes", name: "bob" },
    ]);

    faux.setResponses([fauxAssistantMessage("Hi, Alice.")]);
    await aliceSession.submit({ text: "Hi", requestId: "a" });
    await readUntil(aliceSession, isRunEnd);
    expect(spans.get("alice")).toContain("pi.durable.submit");
    expect(spans.get("alice")).toContain("pi.durable.phase");
    expect(spans.get("bob")).not.toContain("pi.durable.submit");

    faux.setResponses([fauxAssistantMessage("Hi, Bob.")]);
    await bobSession.submit({ text: "Hi", requestId: "b" });
    await readUntil(bobSession, isRunEnd);
    expect(spans.get("bob")).toContain("pi.durable.submit");
    expect(scopes).toHaveLength(2);
  });
});
