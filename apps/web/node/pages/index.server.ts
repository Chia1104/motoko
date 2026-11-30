import { HTTPException } from "hono/http-exception";
import { defineHandler } from "void";

import type { HomeProps } from "../src/props.ts";
import { accountOf } from "../src/server/session.ts";

// The chat follows its sessions over SSE and folds their events in the browser: nothing of it renders on the server.
export const ssr = false;

export const loader = defineHandler<HomeProps>(async (c) => {
  const account = await accountOf(c.req.raw);
  if (account === undefined) throw new HTTPException(302, { res: c.redirect("/signin") });
  return { account: { email: account.email, name: account.name } };
});
