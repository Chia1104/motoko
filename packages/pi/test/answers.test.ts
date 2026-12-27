// Each test expects what the core docs' "Structured answers" says, as motoko-pi runs it.

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent } from "@chia1104/motoko-core";

import type { AppExtension } from "../src/index.ts";

import {
  call,
  durableMemoryHost,
  expectEveryResumeFolds,
  fauxModels,
  follow,
  isRunEnd,
  openRuntime,
} from "./helpers.ts";

const invoice = z.object({ vendor: z.string(), amount: z.number() });
const extractor = defineAgent({ kind: "extractor", instructions: "You read invoices.", tools: [], output: invoice });

function start(extensions: () => readonly AppExtension[] = () => []) {
  const models = fauxModels();
  const runtime = openRuntime({
    agents: [extractor],
    host: durableMemoryHost(),
    models: models.models,
    ports: {},
    defaultModel: models.model,
    extensionsFor: extensions,
  });
  return { runtime, faux: models.faux };
}

describe("an agent's output on motoko-pi", () => {
  it("ends the run at the answer round, whose stream folds the same from any cursor", async () => {
    const { runtime, faux } = start();
    faux.setResponses([call("answer", { vendor: "Acme", amount: 12 }, "a-1")]);
    const instance = runtime.get(extractor, "alice");
    const session = instance.session((await instance.createSession()).id);
    const live = follow(session);
    await session.submit({ text: "Extract it", requestId: "1" });
    const items = [...(await live.until((read) => read.some((item) => isRunEnd(item.event))))];
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
    await expectEveryResumeFolds(session, items);
    await live.stop();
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
