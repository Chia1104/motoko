import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool, modelCallId, SessionNotFoundError } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";

import type { MotokoHost, InstanceReport } from "../src/index.ts";

import {
  beforeCommits,
  callId,
  durableMemoryHost,
  erasingHost,
  eventually,
  fauxModels,
  isRunEnd,
  lookup,
  memoryHost,
  memoryPlace,
  nextUntil,
  openRuntime,
  readUntil,
  remove,
} from "./helpers.ts";
import type { Ports } from "./helpers.ts";

const wait = defineTool({
  name: "wait",
  description: "Wait",
  tier: "read",
  parameters: z.object({}),
  async execute(_args, { signal }) {
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return { text: "stopped" };
  },
});

const agent = defineAgent<Ports>({
  kind: "notes",
  instructions: "You keep notes.",
  tools: [remove, lookup, wait],
  policy: { requiresApproval: ["write"] },
});

function setup(options: { host?: MotokoHost; reports?: InstanceReport[] } = {}) {
  const { faux, models, model } = fauxModels();
  const ports: Ports = { deleted: [] };
  const runtime = openRuntime({
    agents: [agent],
    host: options.host ?? memoryHost(),
    models,
    ports,
    defaultModel: model,
    ...(options.reports && { onReport: (report: InstanceReport) => options.reports!.push(report) }),
  });
  return { runtime, faux, ports };
}

const runsWith = { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" };

const toolCall = (name: string, id: string) =>
  fauxAssistantMessage(fauxToolCall(name, { key: "a" }, { id }), { stopReason: "toolUse" });

describe("listSessions", () => {
  it("reads the sessions record and writes nothing", async () => {
    let commits = 0;
    const host = beforeCommits(memoryPlace(), async () => {
      commits += 1;
    });
    const reports: InstanceReport[] = [];
    const { runtime } = setup({ host, reports });
    const instance = runtime.get(agent, "alice");
    const created = [await instance.createSession(), await instance.createSession(), await instance.createSession()];
    expect(commits).toBeGreaterThan(0);

    const before = commits;
    const listed = await instance.listSessions();
    expect(listed).toEqual(created);
    expect(listed.every((session) => session.createdAt > 0)).toBe(true);
    expect(await instance.listSessions()).toEqual(created);
    expect(commits).toBe(before);
    expect(reports).toEqual([]);
  });
});

describe("a session as a list shows it", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is titled by the start of its first message, on one line, and updated by each message or continue it takes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runtime, faux } = setup();
    const instance = runtime.get(agent, "alice");
    vi.setSystemTime(1_000);
    const { id } = await instance.createSession();
    expect(await instance.listSessions()).toEqual([{ id, createdAt: 1_000, updatedAt: 1_000, status: "idle" }]);

    const session = instance.session(id);
    faux.setResponses([fauxAssistantMessage("Sure."), fauxAssistantMessage("Done.")]);
    vi.setSystemTime(2_000);
    await session.submit({ text: "  Plan the\n\ttrip   to Kyoto ", requestId: "m-1" });
    await readUntil(session, isRunEnd);
    expect(await instance.listSessions()).toEqual([
      { id, createdAt: 1_000, updatedAt: 2_000, title: "Plan the trip to Kyoto", status: "idle" },
    ]);

    vi.setSystemTime(3_000);
    await session.submit({ text: "Again", requestId: "m-1" });
    expect(await instance.listSessions()).toMatchObject([{ updatedAt: 2_000 }]);
    vi.setSystemTime(4_000);
    await session.submit({ text: "And book a hotel", requestId: "m-2" });
    await readUntil(session, (_event, items) => items.filter(({ event }) => isRunEnd(event)).length === 2);
    vi.setSystemTime(5_000);
    await session.continue({ requestId: "c-1" });
    await readUntil(session, (_event, items) => items.filter(({ event }) => isRunEnd(event)).length === 3);
    expect(await instance.listSessions()).toEqual([
      { id, createdAt: 1_000, updatedAt: 5_000, title: "Plan the trip to Kyoto", status: "idle" },
    ]);
  });
});

describe("a session's tools", () => {
  it("offers only the tools it selects: a call of another one never runs", async () => {
    const { runtime, faux, ports } = setup();
    const instance = runtime.get(agent, "t");
    const { id } = await instance.createSession({ tools: ["lookup"] });
    const session = instance.session(id);
    expect(await session.settings()).toEqual({ ...runsWith, tools: ["lookup"] });

    faux.setResponses([toolCall("remove", "rm-1"), fauxAssistantMessage("Done.")]);
    await session.submit({ text: "Delete a", requestId: "1" });
    const items = await readUntil(session, isRunEnd);
    const view = foldEvents(items.map((item) => item.event));
    expect(items.some((item) => item.event.type === "approval:request")).toBe(false);
    expect(items.find((item) => item.event.type === "tool:end")?.event).toMatchObject({ status: "error" });
    expect(view.status).toBe("idle");
    expect(ports.deleted).toEqual([]);
  });
});

describe("a session's approval rule", () => {
  it("gates what the session's rule names, which the agent's policy alone would run", async () => {
    const { runtime, faux } = setup();
    const instance = runtime.get(agent, "r");
    const { id } = await instance.createSession({ requiresApproval: { add: ["read"] } });
    const session = instance.session(id);
    expect(await session.settings()).toMatchObject({ requiresApproval: { add: ["read"] } });

    faux.setResponses([toolCall("lookup", "lk-1"), fauxAssistantMessage("Done.")]);
    await session.submit({ text: "Look a up", requestId: "1" });
    await readUntil(session, (event) => event.type === "approval:request");
    const toolCallId = await callId(session, "lk-1");
    expect(await session.approve([{ toolCallId, approved: true }])).toEqual([{ toolCallId, outcome: "applied" }]);
    const items = await readUntil(session, isRunEnd);
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
  });

  it("runs without a decision what the session's rule no longer gates", async () => {
    const { runtime, faux, ports } = setup();
    const instance = runtime.get(agent, "r");
    const session = instance.session((await instance.createSession({ requiresApproval: [] })).id);
    faux.setResponses([toolCall("remove", "rm-1"), fauxAssistantMessage("Done.")]);
    await session.submit({ text: "Delete a", requestId: "1" });
    const items = await readUntil(session, isRunEnd);
    expect(items.some((item) => item.event.type === "approval:request")).toBe(false);
    expect(ports.deleted).toEqual(["a"]);

    await session.configure({ requiresApproval: null });
    expect(await session.settings()).toEqual({ ...runsWith, tools: ["remove", "lookup", "wait"] });
    faux.setResponses([toolCall("remove", "rm-2"), fauxAssistantMessage("Done.")]);
    await session.submit({ text: "Delete a", requestId: "2" });
    await readUntil(session, (event) => event.type === "approval:request" && modelCallId(event.toolCallId) === "rm-2");
  });
});

it("refuses `model: null` when neither the agent nor the runtime has a model to put back", async () => {
  const { models, model } = fauxModels();
  const runtime = openRuntime({ agents: [agent], host: memoryHost(), models, ports: { deleted: [] } });
  const instance = runtime.get(agent, "m");
  const session = instance.session((await instance.createSession({ model })).id);
  await expect(session.configure({ model: null })).rejects.toBeInstanceOf(TypeError);
  expect((await session.settings()).model).toEqual(model);
});

describe("deleting a session", () => {
  it("stops its run, ends its readers and hides it at once; the others stay", async () => {
    const { host, asked } = erasingHost();
    const { runtime, faux } = setup({ host });
    const instance = runtime.get(agent, "d");
    const kept = await instance.createSession();
    const doomed = await instance.createSession();
    const session = instance.session(doomed.id);
    faux.setResponses([toolCall("wait", "w-1"), fauxAssistantMessage("Done.")]);
    await session.submit({ text: "Wait", requestId: "1" });
    const reader = session.events()[Symbol.asyncIterator]();
    await nextUntil(reader, (result) => result.value?.event.type === "tool:start");
    const ended = nextUntil(reader, (result) => result.done === true);

    await session.delete();
    await ended;
    expect(await instance.listSessions()).toEqual([kept]);
    await expect(session.submit({ text: "Again", requestId: "2" })).rejects.toBeInstanceOf(SessionNotFoundError);
    await expect(session.settings()).rejects.toBeInstanceOf(SessionNotFoundError);
    await expect(session.delete()).rejects.toBeInstanceOf(SessionNotFoundError);
    await eventually(() => runtime.inspect().instances.every((held) => held.operations === 0));
    expect(faux.state.callCount).toBe(1);
    expect(asked).toEqual([[Number(doomed.id)]]);
  });

  it("asks the host to erase it before delete resolves, and again at each close while it is stored", async () => {
    const place = memoryPlace();
    const failing = { now: true };
    const { host, asked } = erasingHost(place, failing);
    const reports: InstanceReport[] = [];
    const { runtime } = setup({ host, reports });
    const instance = runtime.get(agent, "d");
    const kept = await instance.createSession();
    const { id } = await instance.createSession();
    await instance.session(id).delete();
    expect(asked).toEqual([[Number(id)]]);
    expect(reports).toMatchObject([{ source: "runtime", kind: "erase_failed" }]);
    expect(await instance.listSessions()).toEqual([kept]);
    await instance.close();
    expect(asked).toEqual([[Number(id)], [Number(id)]]);
    expect(reports).toMatchObject([
      { source: "runtime", kind: "erase_failed" },
      { source: "runtime", kind: "erase_failed" },
    ]);

    failing.now = false;
    const again = runtime.get(agent, "d");
    expect(await again.listSessions()).toEqual([kept]);
    await again.close();
    expect(asked).toEqual([[Number(id)], [Number(id)], [Number(id)]]);
    expect(reports).toHaveLength(2);
  });

  it("only hides it on a host that cannot erase", async () => {
    const reports: InstanceReport[] = [];
    const { runtime } = setup({ host: durableMemoryHost(), reports });
    const instance = runtime.get(agent, "d");
    const { id } = await instance.createSession();
    await instance.session(id).delete();
    await instance.close();
    expect(await runtime.get(agent, "d").listSessions()).toEqual([]);
    expect(reports).toEqual([]);
  });
});
