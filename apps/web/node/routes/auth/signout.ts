import { defineHandler } from "void";

import { signOut } from "../../src/server/accounts.ts";
import { clearSessionCookie, sessionTokenOf } from "../../src/server/session.ts";

/** Signs out everywhere: OpenAI revokes the app's tokens, and every browser session of the account ends. */
export const POST = defineHandler(async (c) => {
  const token = sessionTokenOf(c);
  if (token !== undefined) await signOut(token);
  clearSessionCookie(c);
  return c.redirect("/signin", 303);
});
