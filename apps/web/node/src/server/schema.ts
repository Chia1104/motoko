import type pg from "pg";

/**
 * The app's own tables, in a schema of their own beside Motoko's `agent_runtime`: who signed in with ChatGPT, the
 * tokens their replies run on, and the browser sessions that reach their instance.
 */
const STATEMENTS = [
  "CREATE SCHEMA IF NOT EXISTS motoko_web",
  // This installation's id: OpenAI names the agent host it registers each sign-in for by it.
  `CREATE TABLE IF NOT EXISTS motoko_web.installation (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    host_id uuid NOT NULL
  )`,
  "INSERT INTO motoko_web.installation (host_id) VALUES (gen_random_uuid()) ON CONFLICT DO NOTHING",
  // One row per ChatGPT account, keyed by the ID token's subject. `credential` is pi-ai's OAuth credential (the
  // tokens, their expiry and scopes, and the client id OpenAI issued), null once the user signs out.
  `CREATE TABLE IF NOT EXISTS motoko_web.accounts (
    account_id text PRIMARY KEY,
    email text,
    name text,
    credential jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  // A browser's sign-in: the SHA-256 of its cookie's token, never the token.
  `CREATE TABLE IF NOT EXISTS motoko_web.web_sessions (
    token_hash text PRIMARY KEY,
    account_id text NOT NULL REFERENCES motoko_web.accounts (account_id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
  )`,
];

/** Creates the app's tables where they are missing. */
export async function migrateApp(pool: pg.Pool): Promise<void> {
  for (const statement of STATEMENTS) await pool.query(statement);
}
