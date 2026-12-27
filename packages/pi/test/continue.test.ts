import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { StreamItem } from "@chia1104/motoko-wire";

import {
  call,
  expectEveryResumeFolds,
  fauxModels,
  fold,
  follow,
  memoryHost,
  openRuntime,
  readUntil,
  runEnds,
} from "./helpers.ts";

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
  const runtime = openRuntime({ agents: [agent], host: memoryHost(), models, ports: {}, defaultModel: model });
  return { faux, instance: runtime.get(agent, "n") };
}

const runEndsOf = (items: readonly StreamItem[]) =>
  items.filter((item) => item.event.type === "run:end").map((item) => item.event);

async function turnLimited() {
  const { faux, instance } = setup();
  const session = instance.session((await instance.createSession({ maxTurns: 1 })).id);
  faux.setResponses([call("lookup", { key: "a" }, "l-1")]);
  const reader = follow(session);
  await session.submit({ text: "What is a?", requestId: "1" });
  await reader.until((items) => runEnds(items) === 1);
  return { faux, instance, session, reader };
}

describe("continuing a run", () => {
  it("folds the same view for a client resuming from any cursor, inside the continued run too", async () => {
    const { faux, session, reader } = await turnLimited();
    await session.configure({ maxTurns: null });
    faux.setResponses([call("lookup", { key: "b" }, "l-2"), fauxAssistantMessage("Both are apples.")]);
    await session.continue({ requestId: "c-1" });
    await reader.until((items) => runEnds(items) === 2);
    await expectEveryResumeFolds(session, reader.items);
    await reader.stop();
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
