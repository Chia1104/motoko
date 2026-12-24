// Each test expects what the core docs' "Session state" says.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineState, defineTool } from "@chia1104/motoko-core";

import { createPiRuntime } from "../src/index.ts";
import type { InstanceReport, MotokoHost, PiRuntime } from "../src/index.ts";

import { after, crashingHost, durableMemoryHost, eventually, fauxModels, memoryPlace } from "./helpers.ts";

let runtime: PiRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

const count = defineState({ name: "count", schema: z.number(), initial: 0 });

/** An agent whose one tool counts its calls in the session's `count`, and tells `seen` what each run of it read. */
const counter = (seen: number[], state = count) =>
  defineAgent({
    kind: "counter",
    instructions: "You count.",
    tools: [
      defineTool({
        name: "count",
        description: "Count one more",
        tier: "read",
        replay: "safe",
        parameters: z.object({}),
        async execute(_args, context) {
          seen.push(await context.state.get(state));
          context.state.update(state, (now) => now + 1);
          return { text: "counted" };
        },
      }),
    ],
  });

const countOnce = [
  fauxAssistantMessage(fauxToolCall("count", {}, { id: "c-1" }), { stopReason: "toolUse" }),
  fauxAssistantMessage("Counted."),
];

function start(
  agent: ReturnType<typeof counter>,
  host: MotokoHost,
  { models, model }: ReturnType<typeof fauxModels>,
  onReport?: (report: InstanceReport) => void,
) {
  runtime = createPiRuntime({
    agents: [agent],
    host,
    models,
    ports: {},
    defaultModel: model,
    ...(onReport !== undefined && { onReport }),
  });
  return runtime.get(agent, "alice");
}

describe("a session's state on motoko-pi", () => {
  it("takes a call's change once, though a crash before its result ran the call again", async () => {
    const seen: number[] = [];
    const agent = counter(seen);
    const place = memoryPlace();
    const models = fauxModels();
    models.faux.setResponses(countOnce);
    const changes = after((writes) => JSON.stringify(writes).includes("runtime.state-changed"));
    const crashed = start(agent, crashingHost(place, changes), models);
    const { id } = await crashed.createSession();
    await crashed.session(id).submit({ text: "Count", requestId: "1" });
    await eventually(() => crashed.state === "failed");
    await runtime!.close();

    const again = start(agent, durableMemoryHost(place), models).session(id);
    await again.wait((await again.submit({ text: "Count", requestId: "1" })).submissionId);
    models.faux.setResponses(countOnce);
    await again.wait((await again.submit({ text: "Again", requestId: "2" })).submissionId);
    expect(seen).toEqual([0, 1, 1]);
  });

  it("reads as its initial value where a deployment's schema refuses the stored one, and reports it", async () => {
    const seen: number[] = [];
    const place = memoryPlace();
    const models = fauxModels();
    models.faux.setResponses(countOnce);
    const before = start(counter(seen), durableMemoryHost(place), models);
    const { id } = await before.createSession();
    await before.session(id).wait((await before.session(id).submit({ text: "Count", requestId: "1" })).submissionId);
    await runtime!.close();

    const reports: InstanceReport[] = [];
    const tens = defineState({ name: "count", schema: z.number().multipleOf(10), initial: 10 });
    const seeTens = defineTool({
      name: "count",
      description: "Read the count",
      tier: "read",
      parameters: z.object({}),
      async execute(_args, { state }) {
        seen.push(await state.get(tens));
        return { text: "read" };
      },
    });
    const deployed = defineAgent({ kind: "counter", instructions: "You count.", tools: [seeTens] });
    models.faux.setResponses(countOnce);
    const session = start(deployed, durableMemoryHost(place), models, (report) => reports.push(report)).session(id);
    await session.wait((await session.submit({ text: "Read it", requestId: "2" })).submissionId);
    expect(seen).toEqual([0, 10]);
    expect(reports).toEqual([
      {
        source: "runtime",
        scope: { kind: "counter", name: "alice" },
        kind: "state_invalid",
        sessionId: id,
        state: "count",
        error: expect.any(String),
      },
    ]);
  });
});
