import { HTTPException } from "hono/http-exception";
import { defineHandler } from "void";

import type { SignInProps } from "../src/props.ts";
import { accountOf } from "../src/server/session.ts";
import { isLoopback } from "../src/server/sign-in.ts";

export const loader = defineHandler<SignInProps>(async (c) => {
  if ((await accountOf(c.req.raw)) !== undefined) throw new HTTPException(302, { res: c.redirect("/") });
  const url = new URL(c.req.url);
  return { error: url.searchParams.get("error"), loopback: isLoopback(url) };
});
