import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";

import {
  call,
  callId,
  fauxModels,
  follow,
  isRunEnd,
  lookup,
  memoryHost,
  openRuntime,
  readUntil,
  runEnds,
} from "./helpers.ts";

const chat = defineAgent({ kind: "chat", instructions: "Chat.", tools: [] });

describe("streaming", () => {
  it("streams a reply as deltas that the stored reply replaces, as a replay shows it", async () => {
    const { faux, models, model } = fauxModels({ tokensPerSecond: 200, tokenSize: { min: 2, max: 2 } });
    const text = "Streaming replies arrive in pieces before the whole reply is stored as one entry.";
    faux.setResponses([fauxAssistantMessage([fauxThinking("Let me think."), fauxText(text)])]);
    const runtime = openRuntime({
      agents: [chat],
      host: memoryHost(),
      models,
      ports: {},
      defaultModel: model,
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

  it("names a call by one id from its draft to its end, and a later round's call that reuses its id by another", async () => {
    const { faux, models, model } = fauxModels({ tokensPerSecond: 50, tokenSize: { min: 2, max: 2 } });
    faux.setResponses([
      call("lookup", { key: "a" }, "call-0"),
      call("lookup", { key: "b" }, "call-0"),
      fauxAssistantMessage("Found both."),
    ]);
    const finder = defineAgent({ kind: "finder", instructions: "Find notes.", tools: [lookup] });
    const runtime = openRuntime({
      agents: [finder],
      host: memoryHost(),
      models,
      ports: {},
      defaultModel: model,
      settings: { progress: { partialIntervalMs: 5 } },
    });
    const instance = runtime.get(finder, "s");
    const session = instance.session((await instance.createSession()).id);
    const live = follow(session);
    await session.submit({ text: "Find a and b", requestId: "1" });
    const items = await live.until((read) => runEnds(read) === 1);
    await live.stop();
    const seen = items.flatMap(({ event }) =>
      event.type === "tool:draft" || event.type === "tool:start" || event.type === "tool:end"
        ? [[event.type, event.toolCallId]]
        : [],
    );
    const first = seen[0]![1]!;
    const second = await callId(session, "call-0");
    expect(second).not.toBe(first);
    expect(seen).toEqual(
      [first, second].flatMap((toolCallId) =>
        ["tool:draft", "tool:start", "tool:end"].map((type) => [type, toolCallId]),
      ),
    );
  });
});
