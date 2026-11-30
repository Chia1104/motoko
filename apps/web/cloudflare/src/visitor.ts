import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

/** The cookie that names a visitor's own Durable Object. */
const COOKIE = "motoko_visitor";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The visitor's id, from their cookie: a random UUID nobody else can guess, made on their first visit. It is the name of
 * their object, so it is their instance's scope, and the demo has no other sign-in.
 */
export function visitorOf(c: Context): string {
  const known = getCookie(c, COOKIE);
  if (known !== undefined && UUID.test(known)) return known;
  const visitor = crypto.randomUUID();
  setCookie(c, COOKIE, visitor, {
    httpOnly: true,
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
    path: "/",
    maxAge: 60 * 60 * 24 * 400,
  });
  return visitor;
}

/** The visitor a request's cookie names, without making one: a socket or call to an object comes after the page. */
export function visitorOfRequest(request: Request): string | undefined {
  const cookie = request.headers.get("cookie") ?? "";
  const value = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(cookie)?.[1];
  return value !== undefined && UUID.test(value) ? value : undefined;
}
