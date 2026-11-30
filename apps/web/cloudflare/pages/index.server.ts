import { defineHandler } from "void";
import type { InferProps } from "void";

import { visitorOf } from "../src/visitor.ts";

// The chat opens a socket and folds its events in the browser: nothing of it renders on the server.
export const ssr = false;

export type Props = InferProps<typeof loader>;

export const loader = defineHandler((c) => ({ visitor: visitorOf(c) }));
