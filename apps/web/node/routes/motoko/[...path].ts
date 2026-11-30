import { defineHandler } from "void";

import { motoko } from "../../src/server/runtime.ts";

/** Motoko's calls (`POST /motoko/call`) and session follows (`GET /motoko/sessions/:id/events`, as SSE). */
const toMotoko = defineHandler((c) => motoko().handler(c.req.raw));

export const GET = toMotoko;
export const POST = toMotoko;
