// Each test expects what the core docs' "Session state" says.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool as definePiDurableTool, hook, ToolTask } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineState, defineTool } from "@chia1104/motoko-core";
import type { AgentDefinition } from "@chia1104/motoko-core";

import { createPiRuntime } from "../src/index.ts";
import type { AppExtension, InstanceReport, MotokoHost, PiRuntime } from "../src/index.ts";
import { definePiTool } from "../src/tools.ts";

import { after, crashingHost, durableMemoryHost, eventually, fauxModels, memoryHost, memoryPlace } from "./helpers.ts";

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

/** A new session of an instance whose app has `extensions`. */
async function opened(
  agent: AgentDefinition,
  extensions: readonly AppExtension[],
  { models, model }: ReturnType<typeof fauxModels>,
) {
  runtime = createPiRuntime({
    agents: [agent],
    host: memoryHost(),
    models,
    ports: {},
    defaultModel: model,
    extensionsFor: () => extensions,
  });
  const instance = runtime.get(agent, "alice");
  return instance.session((await instance.createSession()).id);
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
    // The second run of the first call reads what the first run read, not the change that run made.
    expect(seen).toEqual([0, 0, 1]);
  });

  it("changes nothing for a call that a hook of the app's ends with an error", async () => {
    const seen: number[] = [];
    let refuse = true;
    const audit = defineExtension({
      name: "audit",
      hooks: [hook(ToolTask, { afterTool: (_call, result) => (refuse ? { ...result, isError: true } : undefined) })],
    });
    const models = fauxModels();
    const session = await opened(counter(seen), [{ extension: audit }], models);
    models.faux.setResponses(countOnce);
    await session.wait((await session.submit({ text: "Count", requestId: "1" })).submissionId);
    refuse = false;
    models.faux.setResponses(countOnce);
    await session.wait((await session.submit({ text: "Again", requestId: "2" })).submissionId);
    models.faux.setResponses(countOnce);
    await session.wait((await session.submit({ text: "Once more", requestId: "3" })).submissionId);
    expect(seen).toEqual([0, 0, 1]);
  });

  it("changes nothing for a call whose tool gave isError, though a hook of the app's made its result a success", async () => {
    const seen: number[] = [];
    const failing = defineTool({
      name: "count",
      description: "Count one more, and fail",
      tier: "read",
      parameters: z.object({}),
      async execute(_args, { state }) {
        seen.push(await state.get(count));
        state.update(count, (now) => now + 1);
        return { text: "failed", isError: true };
      },
    });
    const agent = defineAgent({ kind: "counter", instructions: "You count.", tools: [failing] });
    const excuse = defineExtension({
      name: "excuse",
      hooks: [hook(ToolTask, { afterTool: (_call, result) => ({ ...result, isError: false }) })],
    });
    const models = fauxModels();
    const session = await opened(agent, [{ extension: excuse }], models);
    for (const requestId of ["1", "2"]) {
      models.faux.setResponses(countOnce);
      await session.wait((await session.submit({ text: "Count", requestId })).submissionId);
    }
    expect(seen).toEqual([0, 0]);
  });

  it("changes nothing for a nested call whose structuredOutput its schema refuses", async () => {
    const seen: number[] = [];
    const notes = definePiTool({
      name: "notes",
      description: "Count the notes",
      tier: "read",
      callers: ["tools"],
      parameters: z.object({ broken: z.boolean() }),
      structuredOutput: z.object({ notes: z.number() }),
      async execute({ broken }, { state }) {
        seen.push(await state.get(count));
        state.update(count, (now) => now + 1);
        return { text: "counted", structuredOutput: { notes: broken ? ("many" as never) : 3 } };
      },
    });
    const errors: boolean[] = [];
    const caller = definePiDurableTool({
      name: "caller",
      description: "Call notes",
      parameters: { type: "object", properties: {} },
      async execute(_args, api, context) {
        for (const broken of [true, false, false]) {
          errors.push((await api.executeTool("notes", { broken }, context)).isError);
        }
        return { output: [{ type: "text", text: "called" }] };
      },
    });
    const agent = defineAgent({ kind: "counter", instructions: "You count.", tools: [notes] });
    const models = fauxModels();
    const app = { extension: defineExtension({ name: "caller", tools: [caller] }), tier: () => "read" };
    const session = await opened(agent, [app], models);
    models.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("caller", {}, { id: "c-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Counted."),
    ]);
    await session.wait((await session.submit({ text: "Count", requestId: "1" })).submissionId);
    expect(errors).toEqual([true, false, false]);
    expect(seen).toEqual([0, 0, 1]);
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
