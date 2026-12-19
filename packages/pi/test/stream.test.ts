import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";

import { createPiRuntime } from "../src/index.ts";
import type { PiRuntime } from "../src/index.ts";

import { isRunEnd, memoryHost, readUntil } from "./helpers.ts";

const chat = defineAgent({ kind: "chat", instructions: "Chat.", tools: [] });

let runtime: PiRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

describe("streaming", () => {
  it("streams a reply as deltas that the stored reply replaces, as a replay shows it", async () => {
    const faux = fauxProvider({ tokensPerSecond: 200, tokenSize: { min: 2, max: 2 } });
    const models = createModels();
    models.setProvider(faux.provider);
    const text = "Streaming replies arrive in pieces before the whole reply is stored as one entry.";
    faux.setResponses([fauxAssistantMessage([fauxThinking("Let me think."), fauxText(text)])]);
    runtime = createPiRuntime({
      agents: [chat],
      host: memoryHost(),
      models,
      ports: {},
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    });
    const instance = runtime.get(chat, "s");
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Talk", requestId: "t" });
    const items = await readUntil(session, isRunEnd);
    const events = items.map((item) => item.event);

    const deltas = events.filter((event) => event.type === "assistant:delta");
    expect(events.some((event) => event.type === "assistant:start")).toBe(true);
    expect(deltas.length).toBeGreaterThan(1);
    const streamed = deltas.flatMap((event) => (event.channel === "text" ? [event.delta] : [])).join("");
    expect(text.startsWith(streamed)).toBe(true);

    const view = foldEvents(events);
    expect(view.items).toMatchObject([
      { kind: "user", text: "Talk" },
      { kind: "assistant", text, thinking: "Let me think.", streaming: false },
    ]);
    const stored = events.filter((event) => event.type !== "assistant:start" && event.type !== "assistant:delta");
    expect(foldEvents(stored)).toEqual(view);
  });
});
