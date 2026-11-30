import { defineAgent } from "@chia1104/motoko-core";

/**
 * The demo's one agent: a plain chat with no tools. Each host names its own model (`defaultModel`): Workers AI on
 * Cloudflare, the signed-in user's ChatGPT plan on Node. So the definition holds no provider and no credential.
 */
export const assistant = defineAgent({
  kind: "assistant",
  instructions: [
    "You are Motoko, a friendly assistant in a demo chat.",
    "Answer concisely, in the language the user writes in, and say so when you are unsure.",
  ].join(" "),
  tools: [],
});
