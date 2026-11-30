import { defineHandler } from "void";

import { completeSignIn } from "../../src/server/sign-in.ts";

/** Where OpenAI sends the browser back to, when the browser runs on this machine. */
export const GET = defineHandler((c) => completeSignIn(c, new URL(c.req.url).searchParams));
