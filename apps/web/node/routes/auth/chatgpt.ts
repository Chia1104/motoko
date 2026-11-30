import { defineHandler } from "void";

import { beginSignIn } from "../../src/server/sign-in.ts";

/** Starts Sign in with ChatGPT: the browser goes to OpenAI. */
export const GET = defineHandler((c) => beginSignIn(c));
