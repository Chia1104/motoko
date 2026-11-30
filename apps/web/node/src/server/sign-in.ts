import type { Context } from "hono";

import { hostId, openWebSession, saveSignIn } from "./accounts.ts";
import { CALLBACK_PATH, finishSignIn, startSignIn } from "./chatgpt.ts";
import type { PendingSignIn } from "./chatgpt.ts";
import { config } from "./config.ts";
import { once } from "./once.ts";
import { setSessionCookie, setSignInCookie, takeSignInCookie } from "./session.ts";

/** How long a sign-in waits for the browser to come back. */
const PENDING_MS = 10 * 60_000;

/** Sign-ins sent to OpenAI and not yet back, by their state. They live in this process: a restart starts them over. */
const pending = () => once("pending-sign-ins", () => new Map<string, PendingSignIn>());

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** Whether the page was opened on this machine, where OpenAI's loopback redirect reaches the server itself. */
export const isLoopback = (url: URL) => LOOPBACK.has(url.hostname);

const failed = (c: Context, reason: string) => c.redirect(`/signin?error=${encodeURIComponent(reason)}`, 303);

/**
 * Sends the browser to ChatGPT. OpenAI returns it to `http://127.0.0.1:<port>/auth/callback` only: on this machine
 * that is the server, and from elsewhere the user pastes the address the browser ended on.
 */
export async function beginSignIn(c: Context): Promise<Response> {
  const url = new URL(c.req.url);
  // The sign-in comes back to 127.0.0.1, so it starts there too, or the cookies it sets would be another site's.
  if (url.hostname === "localhost") {
    url.hostname = "127.0.0.1";
    return c.redirect(url.href);
  }
  const port = config.callbackPort ?? (isLoopback(url) ? url.port || "80" : "1455");
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
  const started = startSignIn({ hostId: await hostId(), redirectUri });

  const now = Date.now();
  for (const [state, sign] of pending()) if (now - sign.startedAt > PENDING_MS) pending().delete(state);
  pending().set(started.state, started.pending);
  setSignInCookie(c, started.state);
  return c.redirect(started.url);
}

/**
 * Completes a sign-in from the query of the address OpenAI sent the browser back to, as the callback route gets it or
 * as the user pasted it: the tokens are kept, and the browser gets a session of its own.
 */
export async function completeSignIn(c: Context, returned: URLSearchParams): Promise<Response> {
  const state = returned.get("state");
  const started = takeSignInCookie(c);
  const sign = state === null ? undefined : pending().get(state);
  // Only the browser that started a sign-in completes it: someone else's return would sign this browser in as them.
  if (state === null || sign === undefined || started !== state) return failed(c, "This sign-in expired. Try again.");
  pending().delete(state);

  const error = returned.get("error");
  if (error !== null) return failed(c, `ChatGPT did not sign you in (${error}).`);
  const code = returned.get("code");
  const clientId = returned.get("client_id");
  if (code === null || clientId === null) return failed(c, "ChatGPT's answer is missing its code.");

  try {
    const signedIn = await finishSignIn(sign, { code, clientId });
    await saveSignIn(signedIn);
    const session = await openWebSession(signedIn.accountId);
    setSessionCookie(c, session.token, session.maxAgeSeconds);
    return c.redirect("/", 303);
  } catch (cause) {
    console.error("Sign in with ChatGPT failed:", cause);
    return failed(c, cause instanceof Error ? cause.message : "Signing in failed.");
  }
}
