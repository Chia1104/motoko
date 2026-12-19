// One object per user, whose agent may ask another user's agent: a deferred tool's call in one object asks the other
// object over RPC, and the asked object's `deliverReply` brings the answer back.
import { createModels } from "@earendil-works/pi-ai/models";
import { Agent } from "agents";
import { createAI } from "agents/models/pi-ai";
import type { AI } from "agents/models/pi-ai";
import * as z from "zod";

import { MotokoCapability } from "@chia1104/motoko-cloudflare";
import { defineAgent, defineDeferredTool, ReplyNotPendingError, SessionNotFoundError } from "@chia1104/motoko-core";
import type { DeferredContext, ReplyAddress, ReplyInput } from "@chia1104/motoko-core";

interface Env extends Cloudflare.Env {
  readonly AI: Ai;
  readonly NOTES: DurableObjectNamespace<NotesAgent>;
}

interface NotesPorts {
  readonly users: DurableObjectNamespace<NotesAgent>;
}

const askUser = defineDeferredTool({
  name: "ask_user",
  description: "Ask another user's agent a question; it answers when its own run ends.",
  tier: "read",
  parameters: z.object({ user: z.string(), sessionId: z.string(), question: z.string() }),
  async start({ user, sessionId, question }, { ports, requestId, replyTo }: DeferredContext<NotesPorts>) {
    await ports.users.getByName(user).ask(sessionId, question, requestId, replyTo);
  },
});

const notesAgent = defineAgent<NotesPorts>({
  kind: "notes",
  instructions: "You keep the user's notes. Ask another user's agent what only their notes say.",
  tools: [askUser],
});

/** pi-ai model access over Workers AI and AI Gateway: the Worker holds no provider key. */
function modelsOf(ai: AI) {
  const models = createModels();
  models.setProvider(ai.provider);
  return models;
}

export class NotesAgent extends Agent<Env> {
  readonly #ai = createAI({ binding: this.env.AI });
  readonly #model = this.#ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
  readonly motoko = new MotokoCapability<NotesPorts>({
    agent: notesAgent,
    models: modelsOf(this.#ai),
    defaultModel: { provider: this.#model.provider, modelId: this.#model.id },
    ports: { users: this.env.NOTES },
    // The way back to the object that asked: its own `reply` method.
    deliverReply: async ({ to, text, isError }) => {
      const reply = { toolCallId: to.toolCallId, token: to.token, text, isError };
      await this.env.NOTES.getByName(to.scope.name).reply(to.sessionId, reply);
    },
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.lifecycle.use(this.motoko);
  }

  /** Another object's call asks this agent: the run's answer goes to `replyTo` when the run ends. */
  async ask(sessionId: string, text: string, requestId: string, replyTo: ReplyAddress): Promise<string> {
    return (await (await this.motoko.instance()).session(sessionId).submit({ text, requestId, replyTo })).submissionId;
  }

  /** The asked object's reply. One refused for good resolves, so the asked object stops trying. */
  async reply(sessionId: string, input: ReplyInput): Promise<string> {
    try {
      return (await (await this.motoko.instance()).session(sessionId).reply(input)).outcome;
    } catch (error) {
      if (error instanceof ReplyNotPendingError || error instanceof SessionNotFoundError) return "refused";
      throw error;
    }
  }
}
