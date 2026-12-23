// Each test expects what the "Every session's events" section of the pi docs' "Events from committed state" says.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDelegate, defineTool } from "@chia1104/motoko-core";
import type { SessionInfo } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { createPiRuntime } from "../src/index.ts";
import type { InstanceEvent, InstanceReport, MotokoHost, PiRuntime, PiRuntimeOptions } from "../src/index.ts";
import { heldStreams } from "../src/runtime.ts";

import {
  durableMemoryHost,
  eventually,
  fauxModels,
  follow,
  isRunEnd,
  memoryHost,
  memoryPlace,
  readUntil,
  runEnds,
} from "./helpers.ts";

const remove = defineTool({
  name: "remove",
  description: "Delete a note",
  tier: "write",
  parameters: z.object({ key: z.string() }),
  async execute({ key }) {
    return { text: `deleted ${key}` };
  },
});

const keeper = defineAgent({
  kind: "keeper",
  instructions: "You keep notes.",
  tools: [remove],
  policy: { requiresApproval: ["write"] },
});

const desk = defineAgent({
  kind: "desk",
  instructions: "You run the desk.",
  tools: [remove, defineDelegate({ name: "keep", description: "Hand to the keeper", tier: "delegate", agent: keeper })],
  policy: { requiresApproval: ["write"] },
});

const removes = (id: string) =>
  fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id }), { stopReason: "toolUse" });

const runtimes: PiRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

function start(
  responses: FauxResponseStep[],
  { host = memoryHost(), onEvent }: { host?: MotokoHost; onEvent?: PiRuntimeOptions<unknown>["onEvent"] } = {},
) {
  const { faux, models, model } = fauxModels();
  faux.setResponses(responses);
  const heard: InstanceEvent[] = [];
  const reports: InstanceReport[] = [];
  const runtime = createPiRuntime({
    agents: [desk],
    host,
    models,
    ports: {},
    defaultModel: model,
    settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } },
    onEvent: (event) => {
      heard.push(event);
      return onEvent?.(event);
    },
    onReport: (report) => reports.push(report),
  });
  runtimes.push(runtime);
  const instance = runtime.get(desk, "alice");
  const of = (sessionId: string): MotokoEvent[] =>
    heard.filter((each) => each.sessionId === sessionId).map(({ event }) => event);
  const ends = (sessionId: string) => of(sessionId).filter(isRunEnd).length;
  return { runtime, instance, heard, reports, of, ends };
}

describe("onEvent", () => {
  it("hears what a session's live reader reads, and a session that no one reads", async () => {
    const { instance, heard, of, ends } = start(["One.", "Two.", "Three."].map((text) => fauxAssistantMessage(text)));
    const read = instance.session((await instance.createSession()).id);
    const reader = follow(read);
    await eventually(() => heldStreams(instance).readers === 1);
    await read.submit({ text: "1", requestId: "1" });
    await read.submit({ text: "2", requestId: "2" });
    await reader.until((items) => runEnds(items) === 2);
    await reader.stop();
    expect(of(read.id)).toEqual(reader.items.map((item) => item.event));

    const unread = instance.session((await instance.createSession()).id);
    await unread.submit({ text: "3", requestId: "3" });
    await eventually(() => ends(unread.id) === 1);
    expect(foldEvents(of(unread.id))).toEqual(
      foldEvents((await readUntil(unread, isRunEnd)).map((item) => item.event)),
    );
    expect(heard.every(({ scope }) => scope === instance.scope)).toBe(true);
  });

  it("hears a compaction of an idle session to its end, and holds nothing after it", async () => {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { instance, of, ends } = start([
      fauxAssistantMessage("Hello."),
      fauxAssistantMessage("Red."),
      async () => {
        await released;
        return fauxAssistantMessage("A summary.");
      },
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Hi", requestId: "1" });
    await session.submit({ text: "What colour are apples?", requestId: "2" });
    await eventually(() => ends(session.id) === 2 && heldStreams(instance).sessions === 0);
    const before = of(session.id).length;
    await session.compact();
    release();
    await eventually(() => of(session.id).some(({ type }) => type === "compaction:end"));
    expect(
      of(session.id)
        .slice(before)
        .map(({ type }) => type),
    ).toEqual(["compaction:start", "session:compacted", "compaction:end"]);
    await eventually(() => heldStreams(instance).sessions === 0);
  });

  it("hears a child session from its run's start to its end, through a call that waits in it", async () => {
    const listed: Promise<SessionInfo[]>[] = [];
    const { instance, heard, of, ends } = start(
      [
        fauxAssistantMessage(fauxToolCall("keep", { task: "Delete a" }, { id: "k" }), { stopReason: "toolUse" }),
        removes("r"),
        fauxAssistantMessage("Deleted."),
        fauxAssistantMessage("Done."),
      ],
      {
        onEvent({ event }) {
          if (event.type === "approval:request" || event.type === "approval:resolved") {
            listed.push(instance.listSessions());
          }
        },
      },
    );
    const parent = instance.session((await instance.createSession()).id);
    await parent.submit({ text: "Tidy up", requestId: "1" });
    await eventually(() => heard.some(({ event }) => event.type === "approval:request"));
    const childId = heard.find(({ event }) => event.type === "approval:request")!.sessionId;
    expect(childId).not.toBe(parent.id);
    expect(of(childId)[0]).toEqual({ type: "run:start" });
    const child = instance.session(childId);
    await child.approve([{ toolCallId: "r", approved: true }]);
    await eventually(() => ends(parent.id) === 1);
    // A listing the app makes as it hears an event shows the session as that event left it, or later.
    expect((await listed[0])!.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: parent.id, status: "awaiting_approval" },
    ]);
    expect((await listed[1])![0]!.status).not.toBe("awaiting_approval");
    expect(foldEvents(of(childId))).toEqual(foldEvents((await readUntil(child, isRunEnd)).map((item) => item.event)));
  });

  it("hears, once an instance reopens, how the work left in it goes on, and nothing twice", async () => {
    const place = memoryPlace();
    const first = start([removes("r")], { host: durableMemoryHost(place) });
    const { id } = await first.instance.createSession();
    await first.instance.session(id).submit({ text: "Delete a", requestId: "1" });
    await eventually(() => first.of(id).some(({ type }) => type === "approval:request"));
    await first.runtime.close();

    const second = start([fauxAssistantMessage("Deleted.")], { host: durableMemoryHost(place) });
    await second.instance.open();
    expect(second.of(id)).toEqual([]);
    await second.instance.session(id).approve([{ toolCallId: "r", approved: true }]);
    await eventually(() => second.ends(id) === 1);
    expect(second.of(id)[0]).toMatchObject({ type: "approval:resolved", toolCallId: "r" });
    expect(second.of(id).some(({ type }) => type === "run:start")).toBe(false);
  });

  it.each([
    [
      "throw",
      (error: Error) => {
        throw error;
      },
    ],
    ["rejection", (error: Error) => Promise.reject(error)],
  ])("goes on after a %s, which is reported", async (_how, fail) => {
    const error = new Error("the app's own");
    const { instance, ends, reports } = start([fauxAssistantMessage("Hello.")], {
      onEvent: ({ event }) => (event.type === "run:start" ? fail(error) : undefined),
    });
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Hi", requestId: "1" });
    await eventually(() => ends(id) === 1);
    expect(reports).toEqual([{ source: "runtime", scope: instance.scope, kind: "listener_error", error }]);
  });
});
