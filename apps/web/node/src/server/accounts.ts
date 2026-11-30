import { createHash, randomBytes } from "node:crypto";

import type { Credential, CredentialStore, OAuthCredential } from "@earendil-works/pi-ai";
import * as z from "zod";

import type { SignedIn } from "./chatgpt.ts";
import { revoke } from "./chatgpt.ts";
import { pool } from "./db.ts";

/** The one provider an account holds a credential for: OpenAI, on the user's ChatGPT plan. */
const PROVIDER = "openai";

/** How long a browser stays signed in. */
const SESSION_DAYS = 30;

export interface Account {
  readonly accountId: string;
  readonly email: string | null;
  readonly name: string | null;
}

const credentialSchema = z.looseObject({
  type: z.literal("oauth"),
  access: z.string(),
  refresh: z.string(),
  expires: z.number(),
});

const parseCredential = (value: unknown): OAuthCredential | undefined =>
  value === null ? undefined : credentialSchema.parse(value);

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

/** This installation's id, which `pnpm db:migrate` made. */
export async function hostId(): Promise<string> {
  const { rows } = await pool().query<{ host_id: string }>("SELECT host_id FROM motoko_web.installation");
  const id = rows[0]?.host_id;
  if (id === undefined) throw new Error("The database has no installation id: run `pnpm db:migrate`");
  return id;
}

/** Keeps who signed in and their new tokens, replacing any they had. */
export async function saveSignIn({ accountId, email, name, credential }: SignedIn): Promise<void> {
  await pool().query(
    `INSERT INTO motoko_web.accounts (account_id, email, name, credential) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE
       SET email = excluded.email, name = excluded.name, credential = excluded.credential, updated_at = now()`,
    [accountId, email ?? null, name ?? null, JSON.stringify(credential)],
  );
}

/** A new browser session for the account: the token goes in its cookie, its hash in the table. */
export async function openWebSession(accountId: string): Promise<{ token: string; maxAgeSeconds: number }> {
  const token = randomBytes(32).toString("base64url");
  await pool().query(
    `INSERT INTO motoko_web.web_sessions (token_hash, account_id, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [hashOf(token), accountId, SESSION_DAYS],
  );
  return { token, maxAgeSeconds: SESSION_DAYS * 24 * 60 * 60 };
}

/** The signed-in account a browser session's token names, while it holds a credential to run replies on. */
export async function accountOfToken(token: string): Promise<Account | undefined> {
  const { rows } = await pool().query<Account & { account_id: string }>(
    `SELECT a.account_id, a.email, a.name FROM motoko_web.web_sessions s
     JOIN motoko_web.accounts a USING (account_id)
     WHERE s.token_hash = $1 AND s.expires_at > now() AND a.credential IS NOT NULL`,
    [hashOf(token)],
  );
  const row = rows[0];
  return row === undefined ? undefined : { accountId: row.account_id, email: row.email, name: row.name };
}

/**
 * Signs the account out everywhere: OpenAI revokes its tokens, and the app forgets them and every browser session.
 * Its chats stay, for the next sign-in.
 */
export async function signOut(token: string): Promise<void> {
  const { rows } = await pool().query<{ account_id: string; credential: unknown }>(
    `SELECT a.account_id, a.credential FROM motoko_web.web_sessions s
     JOIN motoko_web.accounts a USING (account_id) WHERE s.token_hash = $1`,
    [hashOf(token)],
  );
  const row = rows[0];
  if (row === undefined) return;
  const credential = parseCredential(row.credential);
  // A revocation that fails still signs the user out here; OpenAI lets the tokens lapse on their own.
  if (credential !== undefined) await revoke(credential).catch(() => undefined);
  await pool().query("UPDATE motoko_web.accounts SET credential = NULL, updated_at = now() WHERE account_id = $1", [
    row.account_id,
  ]);
  await pool().query("DELETE FROM motoko_web.web_sessions WHERE account_id = $1", [row.account_id]);
}

/**
 * pi-ai's credential store for one account: its row, read at every model request. A refresh runs inside `modify`
 * while the row is locked, so two requests (or two servers) never both spend the rotating refresh token.
 */
export function accountCredentials(accountId: string): CredentialStore {
  const read = async (providerId: string): Promise<Credential | undefined> => {
    if (providerId !== PROVIDER) return undefined;
    const { rows } = await pool().query<{ credential: unknown }>(
      "SELECT credential FROM motoko_web.accounts WHERE account_id = $1",
      [accountId],
    );
    return rows[0] === undefined ? undefined : parseCredential(rows[0].credential);
  };
  return {
    read,
    async list() {
      return (await read(PROVIDER)) === undefined ? [] : [{ providerId: PROVIDER, type: "oauth" }];
    },
    async modify(providerId, change) {
      if (providerId !== PROVIDER) return undefined;
      const client = await pool().connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query<{ credential: unknown }>(
          "SELECT credential FROM motoko_web.accounts WHERE account_id = $1 FOR UPDATE",
          [accountId],
        );
        const current = rows[0] === undefined ? undefined : parseCredential(rows[0].credential);
        const next = await change(current);
        if (next !== undefined && rows[0] !== undefined) {
          await client.query(
            "UPDATE motoko_web.accounts SET credential = $2, updated_at = now() WHERE account_id = $1",
            [accountId, JSON.stringify(next)],
          );
        }
        await client.query("COMMIT");
        return next ?? current;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async delete(providerId) {
      if (providerId !== PROVIDER) return;
      await pool().query("UPDATE motoko_web.accounts SET credential = NULL, updated_at = now() WHERE account_id = $1", [
        accountId,
      ]);
    },
  };
}
