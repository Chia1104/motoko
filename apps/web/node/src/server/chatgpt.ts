// Sign in with ChatGPT for open-source, self-hosted apps, so each user's replies run on their own ChatGPT plan:
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
//
// The app runs the browser's sign-in itself rather than through pi-ai's flow, which waits on a loopback listener of
// its own: here the server's own route is the redirect. pi-ai still owns the refresh, through `chatgptOAuth`.
import { createHash, randomBytes } from "node:crypto";

import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { createRemoteJWKSet, jwtVerify } from "jose";
import * as z from "zod";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;

/** The API the tokens are for. */
const RESOURCE = "https://api.openai.com/v1";

// Each sign-in registers the app anew; OpenAI returns the client id it issued in the callback.
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";

/** The scope that lets the app send the user's requests on their ChatGPT plan. */
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;

/** Shown on OpenAI's consent screen, the same on every installation. */
const APP_NAME = "Motoko";

/** Where the browser comes back to, on `http://127.0.0.1:<port>`: only the port of a loopback redirect may vary. */
export const CALLBACK_PATH = "/auth/callback";

// Refreshed this long before it expires, so no request starts with a token about to lapse.
const EXPIRY_MARGIN_MS = 3 * 60_000;

const randomToken = () => randomBytes(32).toString("base64url");

/** What one sign-in keeps between sending the browser to OpenAI and its return. */
export interface PendingSignIn {
  readonly verifier: string;
  readonly nonce: string;
  readonly redirectUri: string;
  readonly startedAt: number;
}

/** Where to send the browser for a new sign-in, and what its return is checked against. */
export function startSignIn(options: { readonly hostId: string; readonly redirectUri: string }) {
  const verifier = randomToken();
  const state = randomToken();
  const nonce = randomToken();
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: DYNAMIC_CLIENT_ID,
    agent_name_hint: APP_NAME,
    ext_agent_host_id: `urn:uuid:${options.hostId.toLowerCase()}`,
    response_type: "code",
    redirect_uri: options.redirectUri,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const pending: PendingSignIn = { verifier, nonce, redirectUri: options.redirectUri, startedAt: Date.now() };
  return { url: url.href, state, pending };
}

/** Who signed in, and the credential their replies run on. */
export interface SignedIn {
  /** The verified ID token's subject: the ChatGPT account, and so the name of its Motoko instance. */
  readonly accountId: string;
  readonly email?: string;
  readonly name?: string;
  readonly credential: OAuthCredential;
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  id_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scope: z.string(),
});

async function requestToken(body: URLSearchParams, signal?: AbortSignal) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body,
    ...(signal !== undefined && { signal }),
  });
  if (!response.ok) {
    throw new Error(`ChatGPT sign-in failed (${response.status}): ${await response.text().catch(() => "")}`);
  }
  return tokenSchema.parse(await response.json());
}

/** pi-ai's OAuth credential from a token response: the refresh token rotates, so all of it is replaced together. */
function credentialOf(token: z.output<typeof tokenSchema>, clientId: string): OAuthCredential {
  const scopes = token.scope.split(/\s+/).filter(Boolean);
  if (!scopes.includes(PLAN_SCOPE)) throw new Error("ChatGPT did not grant use of the plan");
  return {
    type: "oauth",
    access: token.access_token,
    refresh: token.refresh_token,
    expires: Date.now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS,
    scopes,
    clientId,
  };
}

const discoverySchema = z.object({
  issuer: z.string(),
  jwks_uri: z.url(),
  revocation_endpoint: z.url().optional(),
});

let discovery: Promise<z.output<typeof discoverySchema>> | undefined;
let keys: ReturnType<typeof createRemoteJWKSet> | undefined;

/** OpenAI's OpenID configuration, read once per process; a failed read is tried again next time. */
function discover() {
  discovery ??= fetch(DISCOVERY_URL)
    .then(async (response) => {
      if (!response.ok) throw new Error(`OpenAI's OpenID configuration answered ${response.status}`);
      return discoverySchema.parse(await response.json());
    })
    .catch((error: unknown) => {
      discovery = undefined;
      throw error;
    });
  return discovery;
}

const claimsSchema = z.object({
  sub: z.string().min(1),
  nonce: z.string(),
  email: z.string().optional(),
  name: z.string().optional(),
});

/** The ID token's claims, once its signature, issuer, audience (the issued client id) and nonce check out. */
async function verifyIdToken(idToken: string, clientId: string, nonce: string) {
  const { issuer, jwks_uri } = await discover();
  keys ??= createRemoteJWKSet(new URL(jwks_uri));
  const { payload } = await jwtVerify(idToken, keys, { issuer, audience: clientId });
  const claims = claimsSchema.parse(payload);
  if (claims.nonce !== nonce) throw new Error("The ID token is for another sign-in");
  return claims;
}

/** Trades the code the browser brought back for the user's tokens, and verifies who they are. */
export async function finishSignIn(
  pending: PendingSignIn,
  returned: { readonly code: string; readonly clientId: string },
): Promise<SignedIn> {
  const token = await requestToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: returned.clientId,
      code: returned.code,
      code_verifier: pending.verifier,
      redirect_uri: pending.redirectUri,
      resource: RESOURCE,
    }),
  );
  if (token.id_token === undefined) throw new Error("ChatGPT returned no ID token");
  const claims = await verifyIdToken(token.id_token, returned.clientId, pending.nonce);
  return {
    accountId: claims.sub,
    ...(claims.email !== undefined && { email: claims.email }),
    ...(claims.name !== undefined && { name: claims.name }),
    credential: credentialOf(token, returned.clientId),
  };
}

const clientIdOf = (credential: OAuthCredential) => z.string().min(1).parse(credential.clientId);

/** Ends the app's use of the user's plan: OpenAI forgets the refresh token, and so every token it led to. */
export async function revoke(credential: OAuthCredential): Promise<void> {
  const { revocation_endpoint } = await discover();
  if (revocation_endpoint === undefined) return;
  const response = await fetch(revocation_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: credential.refresh,
      token_type_hint: "refresh_token",
      client_id: clientIdOf(credential),
    }),
  });
  if (!response.ok) throw new Error(`Revoking the ChatGPT sign-in answered ${response.status}`);
}

/**
 * The OAuth half of pi-ai's OpenAI provider, on this app's sign-in: pi-ai refreshes an expiring token through it, under
 * the credential store's lock, and sends the access token as the request's key.
 */
export const chatgptOAuth: OAuthAuth = {
  name: "OpenAI (ChatGPT plan)",
  isSubscription: true,
  loginLabel: "Sign in with ChatGPT",
  login: () => Promise.reject(new Error("Sign in with ChatGPT on the app's sign-in page")),
  async refresh(credential, signal) {
    const clientId = clientIdOf(credential);
    const token = await requestToken(
      new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: credential.refresh,
        resource: RESOURCE,
      }),
      signal,
    );
    return credentialOf(token, clientId);
  },
  toAuth: async (credential) => ({ apiKey: credential.access }),
};
