// pi and the Agents SDK are the app's own dependencies: its models come from them directly.
import { createModels } from "@earendil-works/pi-ai/models";
import type { Models } from "@earendil-works/pi-ai/models";
import { Agent } from "agents";
import { CLOUDFLARE_PROVIDER_ID, createAI } from "agents/models/pi-ai";
import { defineDurableObject } from "void/durable";

import { MotokoCapability } from "@chia1104/motoko-cloudflare";
import { assistant } from "@chia1104/motoko-web-shared/agent";

/** A Workers AI chat model: the Worker holds no provider key. */
const MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

/**
 * One visitor's chat: an Agents SDK `Agent` whose SQLite holds the visitor's Motoko instance, `{ kind: "assistant",
 * name: <visitor> }`, and whose alarm wakes it. Motoko serves its socket protocol on the agent's own WebSockets.
 */
class AssistantAgent extends Agent<Cloudflare.Env> {
  #models: Models | undefined;

  readonly motoko = new MotokoCapability({
    agent: assistant,
    // Resolved as the instance opens and before each run, so a missing binding fails the runs, not the object: its
    // sessions still list and follow.
    modelsFor: () => this.#modelsOf(),
    defaultModel: { provider: CLOUDFLARE_PROVIDER_ID, modelId: MODEL },
    ports: {},
    connections: this,
    // Closes the instance once no socket follows a session, which also erases the sessions the visitor deleted.
    closeIdleAfterMs: 60_000,
    onReport: (report) => console.error("motoko:", report),
  });

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.lifecycle.use(this.motoko);
  }

  /** pi-ai model access over Workers AI, a binding Void infers from this `env.AI`. */
  #modelsOf(): Models {
    if (this.#models !== undefined) return this.#models;
    // Void binds Workers AI in development only once the CLI is signed in to Cloudflare.
    if (this.env.AI === undefined) throw new Error("Workers AI is not bound: run `void account login`, then restart.");
    const models = createModels();
    models.setProvider(createAI({ binding: this.env.AI }).provider);
    this.#models = models;
    return models;
  }
}

// Void binds it as `ASSISTANT`, which the Agents SDK routes as `/agents/assistant/<name>`, on a SQLite-backed class.
export default defineDurableObject({ name: "assistant", class: AssistantAgent });
