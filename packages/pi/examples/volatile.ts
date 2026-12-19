// pi is the app's own dependency: its extensions and hooks come from it directly.
import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";

import type { JsonObject } from "@chia1104/motoko-core";
import { locateInputs, runInputs } from "@chia1104/motoko-pi";

/** The app's own message of what it worked out for an input, such as drafts, memory or the time. Not Motoko's. */
declare function contextMessage(metadata: JsonObject): Message;

/** Adds each input's context after its user message, in every request of the run, and stores none of it. */
export const volatile = defineExtension({
  name: "volatile",
  hooks: [
    hook(GenerationTask, {
      async beforeRequest({ messages }, api, context) {
        const next = [...messages];
        // From the last, so each insert leaves the places before it as they are.
        for (const { index, metadata } of locateInputs(messages, await runInputs(api, context)).toReversed()) {
          if (index !== undefined && metadata !== undefined) next.splice(index + 1, 0, contextMessage(metadata));
        }
        return { messages: next };
      },
    }),
  ],
});
