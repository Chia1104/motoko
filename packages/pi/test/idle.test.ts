import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Wake } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool, InstanceClosedError } from "@chia1104/motoko-core";
import type { StorageScope, ToolContext } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";

import { createPiRuntime } from "../src/index.ts";
import type { MotokoHost, PiRuntime } from "../src/index.ts";

import {
  durableMemoryHost,
  eventually,
  fauxModels,
  follow,
  isRunEnd,
  memoryPlace,
  readUntil,
  runEnds,
} from "./helpers.ts";

const IDLE = 40;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Ports {
  readonly deleted: string[];
}

let release: () => void = () => undefined;
let holding: () => void = () => undefined;
const hold = defineTool({
  name: "hold",
  description: "Hold until released",
  tier: "read",
  parameters: z.object({}),
  async execute() {
    holding();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { text: "held" };
  },
});

const remove = defineTool({
  name: "remove",
  description: "Delete a note",
  tier: "write",
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<Ports>) {
    ports.deleted.push(key);
    return { text: `deleted ${key}` };
  },
});

const agent = defineAgent<Ports>({
  kind: "notes",
  instructions: "You keep notes.",
  tools: [hold, remove],
  policy: { requiresApproval: ["write"] },
});

const runtimes: PiRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

function setup(options: { host?: MotokoHost; place?: ReturnType<typeof memoryPlace> } = {}) {
  const place = options.place ?? memoryPlace();
  const { faux, models, model } = fauxModels();
  const ports: Ports = { deleted: [] };
  const runtime = createPiRuntime({
    agents: [agent],
    host: options.host ?? durableMemoryHost(place),
    models,
    ports,
    defaultModel: model,
    closeIdleAfterMs: IDLE,
  });
  runtimes.push(runtime);
  return { runtime, faux, models, model, ports, place };
}

describe("an idle instance", () => {
  it("closes, lets another runtime take its scope, and reopens through a handle the app holds", async () => {
    const { runtime, faux, models, model, place } = setup();
    faux.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
    const alice = runtime.get(agent, "alice");
    const { id } = await alice.createSession();
    const session = alice.session(id);
    await session.submit({ text: "First", requestId: "1" });
    const first = await readUntil(session, isRunEnd);
    expect(runtime.inspect().open).toBe(1);

    await eventually(() => alice.state === "dormant");
    expect(runtime.inspect()).toEqual({ open: 0, instances: [] });
    expect(place.log).toEqual(["acquire notes/alice", "release notes/alice"]);

    const other = createPiRuntime({
      agents: [agent],
      host: durableMemoryHost(place),
      models,
      ports: { deleted: [] },
      defaultModel: model,
    });
    runtimes.push(other);
    expect(await other.get(agent, "alice").listSessions()).toMatchObject([{ id }]);
    await other.close();

    expect(runtime.get(agent, "alice")).toBe(alice);
    await session.submit({ text: "Second", requestId: "2" });
    expect(alice.state).toBe("open");
    const back = await readUntil(session, isRunEnd, { from: first.at(-1)!.cursor });
    expect(back.some((item) => item.event.type === "stream:reset")).toBe(false);
    expect(
      back.filter((item) => item.event.type === "user").map((item) => item.event.type === "user" && item.event.text),
    ).toEqual(["Second"]);
    const whole = await readUntil(session, (_event, items) => runEnds(items) === 2);
    expect(foldEvents([...first, ...back].map((item) => item.event))).toEqual(
      foldEvents(whole.map((item) => item.event)),
    );
    expect(place.log).toEqual([
      "acquire notes/alice",
      "release notes/alice",
      "acquire notes/alice",
      "release notes/alice",
      "acquire notes/alice",
    ]);
  });

  it("stays open while a reader is attached, and closes once it leaves", async () => {
    const { runtime } = setup();
    const instance = runtime.get(agent, "r");
    const { id } = await instance.createSession();
    const reader = follow(instance.session(id));
    await eventually(() => runtime.inspect().instances[0]?.readers === 1);
    await pause(IDLE * 5);
    expect(instance.state).toBe("open");
    await reader.stop();
    await eventually(() => instance.state === "dormant");
  });

  it("stays open while a run is in progress, and closes once it ends", async () => {
    const { runtime, faux } = setup();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ]);
    const instance = runtime.get(agent, "w");
    const { id } = await instance.createSession();
    const running = new Promise<void>((resolve) => {
      holding = resolve;
    });
    await instance.session(id).submit({ text: "Hold", requestId: "1" });
    await running;
    await pause(IDLE * 5);
    expect(instance.state).toBe("open");
    release();
    await eventually(() => instance.state === "dormant");
    const items = await readUntil(instance.session(id), isRunEnd);
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
  });

  it("is not kept open by a call parked for approval, and approve() reopens it and completes the run", async () => {
    const { runtime, faux, ports } = setup();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Removed."),
    ]);
    const instance = runtime.get(agent, "p");
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Delete a", requestId: "1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await eventually(() => instance.state === "dormant");
    expect(ports.deleted).toEqual([]);

    expect(await session.approve([{ toolCallId: "rm-1", approved: true }])).toEqual([
      { toolCallId: "rm-1", outcome: "applied" },
    ]);
    const items = await readUntil(session, isRunEnd);
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
    expect(ports.deleted).toEqual(["a"]);
    const view = foldEvents(items.map((item) => item.event));
    expect(view.items.find((item) => item.kind === "tool")).toMatchObject({
      status: "ok",
      approval: { approved: true },
    });
  });

  it("reopens for a sleep due after it closed, so the sleeping work is not stranded", async () => {
    const { runtime, faux } = setup();
    // A transient provider error makes pi-durable's generation sleep its retry backoff, 2 s by default.
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
      fauxAssistantMessage("Recovered."),
    ]);
    const instance = runtime.get(agent, "s");
    const { id } = await instance.createSession();
    const submittedAt = Date.now();
    await instance.session(id).submit({ text: "Hi", requestId: "1" });
    await eventually(() => instance.state === "dormant" && faux.state.callCount === 1);
    const [held] = runtime.inspect().instances;
    expect(held).toMatchObject({ scope: { kind: "notes", name: "s" }, state: "dormant" });
    expect(held?.wakeAt).toBeGreaterThan(submittedAt + IDLE);
    expect(runtime.inspect().open).toBe(0);

    await eventually(() => faux.state.callCount === 2, 10_000);
    const items = await readUntil(instance.session(id), isRunEnd);
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
    expect(items.find((item) => item.event.type === "assistant:end" && item.event.text === "Recovered.")).toBeDefined();
    await eventually(() => runtime.inspect().instances.length === 0);
  }, 15_000);
});

describe("a call that comes while an idle close releases the lease", () => {
  it("waits, then reopens: no LeaseHeldError, never two writers, nothing lost", async () => {
    const place = memoryPlace();
    const { promise: releaseStarted, resolve: releasing } = Promise.withResolvers<void>();
    const { promise: gate, resolve: letGo } = Promise.withResolvers<void>();
    let first = true;
    const host = durableMemoryHost(place, {
      async releasing() {
        if (!first) return;
        first = false;
        releasing();
        await gate;
      },
    });
    const { runtime, faux } = setup({ host, place });
    faux.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
    const instance = runtime.get(agent, "race");
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "First", requestId: "1" });
    await readUntil(session, isRunEnd);

    await releaseStarted;
    expect(instance.state).toBe("closing");
    const submitted = session.submit({ text: "Second", requestId: "2" });
    const listed = instance.listSessions();
    await pause(IDLE * 2);
    expect(instance.state).toBe("closing");
    expect(place.log).toEqual(["acquire notes/race"]);
    letGo();

    expect(await submitted).toEqual({ submissionId: expect.any(String), title: "First" });
    expect(await listed).toMatchObject([{ id }]);
    const items = await readUntil(session, (_event, read) => runEnds(read) === 2);
    expect(
      items.filter((item) => item.event.type === "user").map((item) => item.event.type === "user" && item.event.text),
    ).toEqual(["First", "Second"]);
    expect(place.log.slice(0, 3)).toEqual(["acquire notes/race", "release notes/race", "acquire notes/race"]);
    expect(Math.max(...place.writers.values())).toBeLessThanOrEqual(1);
  });
});

describe("closing for good", () => {
  it("keeps its meaning: an explicitly closed or runtime-closed instance never reopens", async () => {
    const { runtime } = setup();
    const instance = runtime.get(agent, "c");
    const { id } = await instance.createSession();
    await eventually(() => instance.state === "dormant");
    await instance.close();
    expect(instance.state).toBe("closed");
    await expect(instance.session(id).submit({ text: "x", requestId: "x" })).rejects.toBeInstanceOf(
      InstanceClosedError,
    );
    const fresh = runtime.get(agent, "c");
    expect(fresh).not.toBe(instance);
    expect(await fresh.listSessions()).toMatchObject([{ id }]);

    const other = runtime.get(agent, "d");
    await other.open();
    await eventually(() => other.state === "dormant");
    await runtime.close();
    expect(other.state).toBe("closed");
    await expect(other.listSessions()).rejects.toBeInstanceOf(InstanceClosedError);
  });
});

describe("with an alarm host", () => {
  it("arms the host with what is due before it closes, and resume() at the alarm reopens it", async () => {
    const place = memoryPlace();
    const arms: { scope: StorageScope; wake: Wake }[] = [];
    const host: MotokoHost = {
      ...durableMemoryHost(place),
      wake: {
        kind: "alarm",
        async arm(scope, wake) {
          arms.push({ scope, wake });
        },
      },
    };
    const { runtime, faux } = setup({ host, place });
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
      fauxAssistantMessage("Recovered."),
    ]);
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Hi", requestId: "1" });
    await eventually(() => instance.state === "dormant");
    expect(runtime.inspect().instances).toEqual([]);
    const last = arms.at(-1)!.wake;
    expect(last.active).toBe(false);
    expect(last.at).toBeGreaterThan(Date.now());

    await pause(last.at! - Date.now() + 10);
    await instance.resume();
    expect(instance.state).toBe("open");
    const items = await readUntil(instance.session(id), isRunEnd);
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
    await eventually(() => instance.state === "dormant");
    expect(arms.at(-1)?.wake).toEqual({ active: false });
  }, 15_000);
});
