// pi is the app's own dependency: its models and providers come from it directly.
import type { AuthContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

import { createAgentRuntime } from "@chia1104/motoko-core";
import { motokoHandler, nodeHost } from "@chia1104/motoko-node";
import { createPostgresStore } from "@chia1104/motoko-store-postgres";
import { assistant } from "@chia1104/motoko-web-shared/agent";

import { accountCredentials } from "./accounts.ts";
import { chatgptOAuth } from "./chatgpt.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { once } from "./once.ts";
import { accountOf } from "./session.ts";

/** No environment variables or files: a user without a sign-in never falls back to a key of the server's. */
const noAmbientAuth: AuthContext = { env: async () => undefined, fileExists: async () => false };

/** OpenAI on the user's ChatGPT plan alone: no API key, and the app's own sign-in in place of pi-ai's. */
const chatgpt = { ...openaiProvider(), auth: { oauth: chatgptOAuth } };

function start() {
  const runtime = createAgentRuntime({
    agents: [assistant],
    // Every instance in one Postgres database, with a lease per instance, so a second server could share it.
    host: nodeHost(createPostgresStore(pool())),
    // One instance per ChatGPT account, so the scope is the credential boundary: an instance's model requests read its
    // own account's tokens, at every request, also when a run carries on after a restart.
    modelsFor: (scope) => {
      const models = createModels({ credentials: accountCredentials(scope.name), authContext: noAmbientAuth });
      models.setProvider(chatgpt);
      return models;
    },
    defaultModel: { provider: "openai", modelId: config.model },
    ports: {},
    closeIdleAfterMs: 5 * 60_000,
    onReport: (report) => console.error("motoko:", report),
  });

  const handler = motokoHandler(runtime, {
    basePath: "/motoko",
    // The signed-in account's own instance, and nobody else's.
    async resolve(request) {
      const account = await accountOf(request);
      if (account === undefined) return new Response("Sign in first", { status: 401 });
      return { agent: assistant, name: account.accountId };
    },
    onError: (error) => console.error("motoko:", error),
  });

  // Carry on what the previous process left unfinished, in every instance, before the first call needs it.
  runtime.recover().catch((error: unknown) => console.error("motoko: recovering failed:", error));

  process.once("SIGTERM", () => {
    // Closing the instances ends their follows, so the HTTP server's close is not held open by them.
    void runtime
      .close()
      .then(() => pool().end())
      .finally(() => process.exit(0));
  });

  return { runtime, handler };
}

/** The process's one runtime and its HTTP handler, made on first use. */
export const motoko = () => once("motoko", start);
