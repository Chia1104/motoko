import { existsSync } from "node:fs";

// The app's `.env`, in development and for a plain `node dist/ssr/index.js`. A value the host already set wins.
if (existsSync(".env")) process.loadEnvFile(".env");

export const config = {
  /** compose.yml's Postgres by default. */
  databaseUrl: process.env.DATABASE_URL ?? "postgres://motoko:motoko@127.0.0.1:5432/motoko",
  /** The OpenAI model replies run on, on the signed-in user's ChatGPT plan. */
  model: process.env.OPENAI_MODEL ?? "gpt-6.2-sol",
  /** The port of the loopback address Sign in with ChatGPT returns to; unset, the page's own. */
  callbackPort: process.env.CHATGPT_CALLBACK_PORT,
} as const;
