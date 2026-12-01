import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { AgentWireEvent } from "@chia1104/motoko-wire";

import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { SessionStore } from "../src/index.ts";

describe("the durable runtime", () => {
  it("ends an unsafe call cut off after it started as aborted, without running it again", async () => {
    const ran: string[] = [];
    const agent = defineAgent({
      kind: "unsafe",
      instructions: "You send mail.",
      tools: [
        defineTool({
          name: "send",
          description: "Send a mail",
          tier: "write",
          parameters: z.object({ to: z.string() }),
          async execute({ to }) {
            ran.push(to);
            return { text: `sent to ${to}` };
          },
        }),
      ],
    });
    const faux = fauxProvider();
    const sent: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("send", { to: "ada" }, { id: "send-1" }), { stopReason: "toolUse" }),
      (context) => {
        sent.push(JSON.stringify(context.messages.at(-1)));
        return fauxAssistantMessage("I could not tell whether it went.");
      },
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    // The process stops right after the call's claim lands, before the call runs.
    const memory = memorySessionStore();
    let cut = false;
    const store: SessionStore = {
      ...memory,
      async commit(scope, id, change) {
        const committed = await memory.commit(scope, id, change);
        if (committed && !cut && change.entries.some(({ entry }) => entry.type === "claim")) {
          cut = true;
          throw new Error("the process stopped");
        }
        return committed;
      },
    };
    const runtime = createDurableRuntime({
      agents: [agent],
      store,
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
    });
    try {
      const instance = runtime.get(agent, "a");
      const { id } = await instance.createSession();
      await instance.session(id).submit({ text: "Mail ada", requestId: "m1" });
      const events: AgentWireEvent[] = [];
      for await (const { event } of instance.session(id).events()) {
        events.push(event);
        if (event.type === "run:end") break;
      }
      expect(cut).toBe(true);
      expect(ran).toEqual([]);
      expect(events.find((event) => event.type === "tool:end")).toMatchObject({ status: "aborted" });
      expect(sent[0]).toContain("may or may not have taken effect");
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "done" });
    } finally {
      await runtime.close();
    }
  });
});
