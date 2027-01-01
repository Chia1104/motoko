import { describe, expect, it } from "vite-plus/test";

import { applyEvent, emptySessionView, foldEvents, publicEvent } from "../src/index.ts";
import type { MotokoEvent } from "../src/index.ts";

const LEAK = "401 Incorrect API key provided: sk-secret";

const quoting: MotokoEvent[] = [
  { type: "run:start" },
  { type: "retry:wait", error: LEAK, at: 1 },
  { type: "assistant:end", messageId: "2", text: "Partial", stopReason: "error", error: LEAK },
  { type: "tool:start", toolCallId: "2:c", toolName: "look", label: "Look", tier: "read", args: {} },
  { type: "tool:end", toolCallId: "2:c", toolName: "look", status: "error", error: LEAK, details: { shown: true } },
  { type: "compaction:end", error: LEAK },
  { type: "run:end", reason: "error", code: "model_error", error: LEAK },
];

describe("publicEvent", () => {
  it("tells an error that quotes someone else in Motoko's words, and keeps the rest of the event", () => {
    expect(quoting.map(publicEvent)).toEqual([
      { type: "run:start" },
      { type: "retry:wait", error: "The model request failed.", at: 1 },
      {
        type: "assistant:end",
        messageId: "2",
        text: "Partial",
        stopReason: "error",
        error: "The model request failed.",
      },
      quoting[3],
      {
        type: "tool:end",
        toolCallId: "2:c",
        toolName: "look",
        status: "error",
        error: "The call failed.",
        details: { shown: true },
      },
      { type: "compaction:end", error: "The compaction failed." },
      { type: "run:end", reason: "error", code: "model_error", error: "The model request failed." },
    ]);
  });

  it("says why Motoko itself ended a call, in fixed words", () => {
    const shown = (error: string) => {
      const event = publicEvent({ type: "tool:end", toolCallId: "1:c", toolName: "look", status: "error", error });
      return event.type === "tool:end" ? event.error : undefined;
    };
    expect(shown("No reply came in time.")).toBe("No reply came in time.");
    expect(shown("This run has used its limit of 1 tool call, so this call did not run. Answer now.")).toBe(
      "The run used up its tool calls.",
    );
    expect(shown("This run has reached its cost limit, so this call did not run. Answer now.")).toBe(
      "The run reached its cost limit.",
    );
    for (const gone of [
      "Tool `look` is not available in this session",
      "<harness>\n[error] Tool look is not available\n</harness>",
    ]) {
      expect(shown(gone)).toBe("The tool is not available.");
    }
    expect(shown(`No reply came in time. ${LEAK}`)).toBe("The call failed.");
  });

  it("leaves a client's view the same but for the errors' words", () => {
    const words = (value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll(/The [a-z ]+ failed\./g, LEAK)) as unknown;
    expect(words(foldEvents(quoting.map(publicEvent)))).toEqual(foldEvents(quoting));
    const failed = applyEvent(emptySessionView(), publicEvent({ type: "compaction:end", error: LEAK }));
    expect(failed.compaction).toEqual({ status: "failed", error: "The compaction failed." });
  });

  it("keeps the errors Motoko words itself, and hides those of a code it does not know", () => {
    const end = (code: string | undefined, error?: string) => {
      const shown = publicEvent({
        type: "run:end",
        reason: "error",
        ...(code !== undefined && { code }),
        ...(error !== undefined && { error }),
      });
      return shown.type === "run:end" ? shown.error : undefined;
    };
    for (const code of ["turn_limit", "time_limit", "budget_exceeded", "no_model"]) expect(end(code, "3")).toBe("3");
    expect(end("no_credentials", LEAK)).toBe("The model request failed.");
    expect(end("faulted", LEAK)).toBe("The run did not finish.");
    expect(end(undefined, LEAK)).toBe("The run did not finish.");
    expect(end("model_error")).toBeUndefined();
  });

  it("gives an event that quotes no error back as it is", () => {
    const events: MotokoEvent[] = [
      { type: "assistant:end", messageId: "1", text: "Hi", stopReason: "stop" },
      { type: "tool:end", toolCallId: "1:c", toolName: "look", status: "ok" },
      { type: "compaction:end" },
      { type: "run:end", reason: "done" },
    ];
    for (const event of events) expect(publicEvent(event)).toBe(event);
  });
});
