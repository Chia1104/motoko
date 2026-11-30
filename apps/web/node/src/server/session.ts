import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import type { Account } from "./accounts.ts";
import { accountOfToken } from "./accounts.ts";

/** The browser's sign-in, a token whose hash names its row in `motoko_web.web_sessions`. */
export const SESSION_COOKIE = "motoko_session";

/** The state of the sign-in this browser started, so a return it did not start is refused. */
export const SIGN_IN_COOKIE = "motoko_sign_in";

const isHttps = (c: Context) => new URL(c.req.url).protocol === "https:";

/** A request's cookie, from its header: Motoko's handler sees a `Request`, not a Hono context. */
function cookieOf(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key !== name) continue;
    try {
      return decodeURIComponent(value.join("="));
    } catch {
      // Not a cookie this app set: the request is signed out.
      return undefined;
    }
  }
  return undefined;
}

/** The signed-in account of a request, if its session is current and the account still holds a credential. */
export async function accountOf(request: Request): Promise<Account | undefined> {
  const token = cookieOf(request, SESSION_COOKIE);
  return token === undefined ? undefined : accountOfToken(token);
}

export function sessionTokenOf(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

export function setSessionCookie(c: Context, token: string, maxAgeSeconds: number): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isHttps(c),
    path: "/",
    maxAge: maxAgeSeconds,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

export function setSignInCookie(c: Context, state: string): void {
  setCookie(c, SIGN_IN_COOKIE, state, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isHttps(c),
    path: "/auth",
    maxAge: 10 * 60,
  });
}

/** The state of the sign-in this browser started, taken: a return is checked once. */
export function takeSignInCookie(c: Context): string | undefined {
  const state = getCookie(c, SIGN_IN_COOKIE);
  deleteCookie(c, SIGN_IN_COOKIE, { path: "/auth" });
  return state;
}
