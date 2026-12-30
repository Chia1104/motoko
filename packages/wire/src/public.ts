import type { MotokoEvent, MotokoEventOf } from "./events.ts";

/** The codes of a run that ended for a reason Motoko words itself, so its `error` holds no one else's text. */
const WORDED = new Set(["turn_limit", "time_limit", "budget_exceeded", "no_model"]);

/** The codes of a run that a model request ended. */
const REQUEST_FAILED = new Set(["model_error", "no_credentials"]);

/**
 * The `error` of a run's end that anyone may read: Motoko's own words, such as `3 turns` for a `turn_limit`. It is
 * `undefined` for a run that ended without an error, or with someone else's words, such as its provider's.
 */
export const publicRunError = ({ code, error }: Pick<MotokoEventOf<"run:end">, "code" | "error">): string | undefined =>
  code !== undefined && WORDED.has(code) ? error : undefined;

/**
 * Why Motoko itself ended a call without its tool's result, by the text the runtimes give the model, each with what a
 * client reads of it. Core's conformance suite holds the runtimes to these texts.
 */
const CALL_ENDED: readonly (readonly [RegExp, string])[] = [
  [/^No reply came in time\.$/, "No reply came in time."],
  [/^This run has used its limit of \d+ tool calls?, so this call did not run\./, "The run used up its tool calls."],
  [/^This run has reached its cost limit, so this call did not run\./, "The run reached its cost limit."],
  [
    /^(?:<harness>\n\[error\] )?Tool .+ is not available(?: in this session)?(?:\n<\/harness>)?$/,
    "The tool is not available.",
  ],
];

const publicToolError = (error: string) => CALL_ENDED.find(([told]) => told.test(error))?.[1] ?? "The call failed.";

/** Makes an event of a session what a client reads, as a transport's `present` option. */
export type PresentEvent = (event: MotokoEvent) => MotokoEvent;

/**
 * An event as a client may read it: an `error` that quotes a provider, a tool or the server is told in Motoko's own
 * words, and everything else is as it was. Such text may hold part of a key, a URL or the server's internals. The
 * transports send every event through it unless the app gives them a `present`, and an app that sends a session's events
 * itself does too.
 */
export function publicEvent(event: MotokoEvent): MotokoEvent {
  switch (event.type) {
    case "assistant:end":
      return event.error === undefined ? event : { ...event, error: "The model request failed." };
    case "retry:wait":
      return { ...event, error: "The model request failed." };
    case "tool:end":
      return event.error === undefined ? event : { ...event, error: publicToolError(event.error) };
    case "compaction:end":
      return event.error === undefined ? event : { ...event, error: "The compaction failed." };
    case "run:end": {
      if (event.error === undefined || publicRunError(event) !== undefined) return event;
      const requested = event.code !== undefined && REQUEST_FAILED.has(event.code);
      return { ...event, error: requested ? "The model request failed." : "The run did not finish." };
    }
    default:
      return event;
  }
}
