// Each test expects what the core docs' "Structured answers" says, as motoko-pi runs it.

import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDelegate } from "@chia1104/motoko-core";

import { createPiRuntime } from "../src/index.ts";
import type { AppExtension, PiRuntime } from "../src/index.ts";

import { durableMemoryHost, expectEveryResumeFolds, fauxModels, follow, isRunEnd, readUntil } from "./helpers.ts";

const invoice = z.object({ vendor: z.string(), amount: z.number() });
const extractor = defineAgent({ kind: "extractor", instructions: "You read invoices.", tools: [], output: invoice });
const desk = defineAgent({
  kind: "desk",
  instructions: "You run the desk.",
  tools: [defineDelegate({ name: "extract", description: "Extract an invoice", tier: "read", agent: extractor })],
});

const runtimes: PiRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

function start(extensions: () => readonly AppExtension[] = () => []) {
  const models = fauxModels();
  const requests: (readonly Message[])[] = [];
  const runtime = createPiRuntime({
    agents: [desk, extractor],
    host: durableMemoryHost(),
    models: models.models,
    ports: {},
    defaultModel: models.model,
    extensionsFor: extensions,
  });
  runtimes.push(runtime);
  const script = (steps: readonly FauxResponseStep[]) =>
    models.faux.setResponses(
      steps.map((step) => (request, options, state, model) => {
        requests.push(request.messages);
        return typeof step === "function" ? step(request, options, state, model) : step;
      }),
    );
  return { runtime, script, requests };
}

const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
  fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

describe("an agent's output on motoko-pi", () => {
  it("ends the run at the answer round, whose stream folds the same from any cursor", async () => {
    const { runtime, script } = start();
    script([toolCall("answer", { vendor: "Acme", amount: 12 }, "a-1")]);
    const instance = runtime.get(extractor, "alice");
    const session = instance.session((await instance.createSession()).id);
    const live = follow(session);
    await session.submit({ text: "Extract it", requestId: "1" });
    const items = [...(await live.until((read) => read.some((item) => isRunEnd(item.event))))];
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
    await expectEveryResumeFolds(session, items);
    await live.stop();
  });

  it("hands a delegate's parent the sub-agent's answer as JSON", async () => {
    const { runtime, script, requests } = start();
    script([
      toolCall("extract", { task: "Read the invoice" }, "d-1"),
      toolCall("answer", { vendor: "Acme", amount: 12 }, "a-1"),
      fauxAssistantMessage("Acme billed 12."),
    ]);
    const instance = runtime.get(desk, "alice");
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "What does the invoice say?", requestId: "1" });
    await readUntil(session, isRunEnd);
    const result = requests[2]!.findLast((message) => message.role === "toolResult");
    expect(result?.content).toEqual([{ type: "text", text: JSON.stringify({ vendor: "Acme", amount: 12 }) }]);
    expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Acme billed 12." });
  });

  it("refuses an app extension with a tool named like the agent's answer", async () => {
    const shadow = defineExtension({
      name: "shadow",
      tools: [
        defineTool({
          name: "answer",
          description: "Answer",
          parameters: { type: "object", properties: {} },
          async execute() {
            return { output: [] };
          },
        }),
      ],
    });
    const { runtime } = start(() => [{ extension: shadow, agents: ["extractor"] }]);
    await expect(runtime.get(extractor, "alice").createSession()).rejects.toThrow(
      "App extension `shadow` has tool `answer`, which agent `extractor` has",
    );
  });
});
