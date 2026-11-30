import { defineHandler } from "void";

import { completeSignIn } from "../../src/server/sign-in.ts";

/**
 * A sign-in whose browser runs on another machine than the server: OpenAI sent it to that machine's 127.0.0.1, and
 * the user pastes the address it ended on.
 */
export const POST = defineHandler(async (c) => {
  const body = await c.req.parseBody();
  const pasted = typeof body.url === "string" ? body.url.trim() : "";
  let returned: URLSearchParams;
  try {
    returned = new URL(pasted).searchParams;
  } catch {
    return c.redirect(`/signin?error=${encodeURIComponent("Paste the whole address, starting with http://")}`, 303);
  }
  return completeSignIn(c, returned);
});
