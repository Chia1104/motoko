import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { callErrorOf, defineAgent, defineTool, runCall, SessionBusyError } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { StreamItem } from "@chia1104/motoko-wire";

import { createPiRuntime } from "../src/index.ts";
import type { PiRuntime } from "../src/index.ts";

import { deferred, expectEveryResumeFolds, fauxModels, follow, memoryHost, readUntil, runEnds } from "./helpers.ts";

let runtime: PiRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

const lookup = defineTool({
  name: "lookup",
  description: "Look up a note",
  tier: "read",
  parameters: z.object({ key: z.string() }),
  async execute({ key }) {
    return { text: `note ${key}: apples` };
  },
});

const agent = defineAgent({ kind: "notes", instructions: "You keep notes.", tools: [lookup] });

function setup() {
  const { faux, models, model } = fauxModels();
  runtime = createPiRuntime({ agents: [agent], host: memoryHost(), models, ports: {}, defaultModel: model });
  return { faux, instance: runtime.get(agent, "n") };
}

const call = (name: string, id: string, args: Record<string, string> = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
const fold = (items: readonly StreamItem[]) => foldEvents(items.map((item) => item.event));
const runEndsOf = (items: readonly StreamItem[]) =>
  items.filter((item) => item.event.type === "run:end").map((item) => item.event);

async function turnLimited() {
  const { faux, instance } = setup();
  const session = instance.session((await instance.createSession({ maxTurns: 1 })).id);
  faux.setResponses([call("lookup", "l-1", { key: "a" })]);
  const reader = follow(session);
  await session.submit({ text: "What is a?", requestId: "1" });
  await reader.until((items) => runEnds(items) === 1);
  return { faux, instance, session, reader };
}

describe("continuing a run", () => {
  it("folds the same view for a client resuming from any cursor, inside the continued run too", async () => {
    const { faux, session, reader } = await turnLimited();
    await session.configure({ maxTurns: null });
    faux.setResponses([call("lookup", "l-2", { key: "b" }), fauxAssistantMessage("Both are apples.")]);
    await session.continue({ requestId: "c-1" });
    await reader.until((items) => runEnds(items) === 2);
    await expectEveryResumeFolds(session, reader.items);
    await reader.stop();
  });

  it("is refused while a run is going, writing nothing", async () => {
    const { faux, instance } = setup();
    const session = instance.session((await instance.createSession()).id);
    const reply = deferred();
    const held: FauxResponseStep = async () => {
      await reply.promise;
      return fauxAssistantMessage("Done.");
    };
    faux.setResponses([held]);
    await session.submit({ text: "Go", requestId: "1" });
    await readUntil(session, (event) => event.type === "user");

    await expect(session.continue({ requestId: "c-1" })).rejects.toBeInstanceOf(SessionBusyError);
    const refused = await runCall(instance, {
      method: "continue",
      params: { sessionId: session.id, requestId: "c-2" },
    }).catch((error: unknown) => error);
    expect(callErrorOf(refused)).toMatchObject({ code: "session_busy" });
    reply.resolve();
    const items = await readUntil(session, (_event, read) => runEnds(read) === 1);
    expect(items.filter((item) => item.event.type === "run:start")).toHaveLength(1);
  });

  it("returns the first continue to a retry with its request ID, made after it or at once, and runs once", async () => {
    const { faux, session, reader } = await turnLimited();
    faux.setResponses([fauxAssistantMessage("a is apples."), fauxAssistantMessage("Again?")]);
    const [first, together] = await Promise.all([
      session.continue({ requestId: "c-1" }),
      session.continue({ requestId: "c-1" }),
    ]);
    expect(together).toEqual(first);
    await reader.until((items) => runEnds(items) === 2);
    expect(await session.continue({ requestId: "c-1" })).toEqual(first);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await reader.stop();
    expect(reader.items.filter((item) => item.event.type === "run:start")).toHaveLength(2);
    expect(faux.getPendingResponseCount()).toBe(1);
  });

  it("ends at once, nothing_to_answer, after an answer, live and in history alike", async () => {
    const { faux, instance } = setup();
    const session = instance.session((await instance.createSession()).id);
    faux.setResponses([fauxAssistantMessage("Hello."), fauxAssistantMessage("Hello again.")]);
    const reader = follow(session);
    await session.submit({ text: "Hi", requestId: "1" });
    await reader.until((items) => runEnds(items) === 1);

    await session.continue({ requestId: "c-1" });
    await reader.until((items) => runEnds(items) === 2);
    expect(runEndsOf(reader.items).at(-1)).toEqual({ type: "run:end", reason: "error", code: "nothing_to_answer" });
    expect(fold(reader.items).items.at(-1)).toEqual({ kind: "notice", reason: "error", code: "nothing_to_answer" });
    expect(faux.getPendingResponseCount()).toBe(1);
    expect(fold(await readUntil(session, (_event, items) => runEnds(items) === 2))).toEqual(fold(reader.items));

    await session.submit({ text: "Hi again", requestId: "2" });
    await reader.until((items) => runEnds(items) === 3);
    await reader.stop();
    expect(fold(await readUntil(session, (_event, items) => runEnds(items) === 3))).toEqual(fold(reader.items));
  });
});
