import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";

import type { Entry, LoggedEntry } from "./log.ts";
import { contextOf, messagesOf, messagesOfEntry, summaryMessage } from "./log.ts";

// Compaction as pi-durable's harness does it, so a session reads the same on either runtime: the same prompts and the
// same cut. `log.ts` places the summary as the same user message.

/** The newest context a compaction keeps, in estimated tokens. */
export const KEEP_RECENT_TOKENS = 20_000;
/** The room a context keeps free for the model's reply, in tokens. A summary takes at most 80% of it. */
export const RESERVE_TOKENS = 16_384;

export const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const TOOL_RESULT_CHARS = 2_000;

/**
 * Where a context may begin: at a reply, or at an input whose run has no tool results to come before its next reply.
 * So a cut never parts a call from its result.
 */
function startsContext(entries: readonly LoggedEntry[], index: number): boolean {
  const { entry } = entries[index]!;
  if (entry.type === "assistant") return messagesOfEntry(entry).length > 0;
  if (entry.type !== "user") return false;
  const next = entries.findIndex((logged, at) => at > index && logged.entry.type === "assistant");
  const until = next === -1 ? entries.length : next;
  return !entries.slice(index + 1, until).some(({ entry: later }) => later.type === "result");
}

/**
 * The tokens of what the model reads of `log`, as pi-durable counts them: what the provider reported for the newest
 * reply since the newest compaction, plus an estimate of every message after it.
 */
export function contextTokens(log: readonly LoggedEntry[]): number {
  const since = log.findLastIndex(({ entry }) => entry.type === "compaction");
  const messages = messagesOf(log);
  const measured = log
    .slice(since + 1)
    .flatMap(({ entry }) => messagesOfEntry(entry))
    .findLast((message) => message.role === "assistant" && calculateContextTokens(message.usage) > 0);
  const from = measured === undefined ? 0 : messages.lastIndexOf(measured) + 1;
  return messages
    .slice(from)
    .reduce(
      (total, message) => total + estimateMessageTokens(message),
      measured?.role === "assistant" ? calculateContextTokens(measured.usage) : 0,
    );
}

const tokensOf = (entry: Entry) =>
  messagesOfEntry(entry).reduce((total, message) => total + estimateMessageTokens(message), 0);

/**
 * What a compaction of `log` summarizes, and the seq of the first entry it keeps, or `undefined` when the context is
 * too small to cut. It keeps the newest `KEEP_RECENT_TOKENS` and cuts at the first place a context may begin from
 * there on, or at the last such place before it.
 */
export function planCompaction(
  log: readonly LoggedEntry[],
): { readonly firstKept: number; readonly messages: readonly Message[] } | undefined {
  const { summary, entries } = contextOf(log);
  let total = 0;
  let reached = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    total += tokensOf(entries[index]!.entry);
    if (total >= KEEP_RECENT_TOKENS) {
      reached = index;
      break;
    }
  }
  if (reached === -1) return undefined;
  const places = entries.flatMap((_, index) => (startsContext(entries, index) ? [index] : []));
  const cut = places.find((index) => index >= reached) ?? places.at(-1);
  if (cut === undefined) return undefined;
  const older = entries.slice(0, cut).flatMap(({ entry }) => messagesOfEntry(entry));
  if (older.length === 0) return undefined;
  return {
    firstKept: entries[cut]!.seq,
    messages: [...(summary === undefined ? [] : [summaryMessage(summary)]), ...older],
  };
}

const textOf = (content: UserMessage["content"]) =>
  typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

function serialize(messages: readonly Message[]): string {
  return messages
    .flatMap((message): string[] => {
      switch (message.role) {
        case "user":
          return [`[User]: ${textOf(message.content)}`];
        case "assistant": {
          const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
          const calls = message.content.flatMap((part) =>
            part.type === "toolCall"
              ? [
                  `${part.name}(${Object.entries(part.arguments)
                    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
                    .join(", ")})`,
                ]
              : [],
          );
          return [
            ...(text.length > 0 ? [`[Assistant]: ${text}`] : []),
            ...(calls.length > 0 ? [`[Assistant tool calls]: ${calls.join("; ")}`] : []),
          ];
        }
        case "toolResult": {
          const text = textOf(message.content);
          const cut = text.length - TOOL_RESULT_CHARS;
          return [
            `[Tool result]: ${cut > 0 ? `${text.slice(0, TOOL_RESULT_CHARS)}\n\n[... ${cut} more characters truncated]` : text}`,
          ];
        }
        default:
          return [];
      }
    })
    .join("\n\n");
}

/** The one message of a summary request. */
export function summaryPrompt(messages: readonly Message[], instructions?: string): UserMessage {
  const focus = instructions === undefined ? "" : `\n\nAdditional focus: ${instructions}`;
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<conversation>\n${serialize(messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}${focus}`,
      },
    ],
    timestamp: Date.now(),
  };
}

/** The summary in a reply to a summary request, or why the reply holds none and whether to ask again. */
export function summaryOf(
  message: AssistantMessage,
): { readonly summary: string } | { readonly error: string; readonly retryable: boolean } {
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return {
      error: `Summarization failed: ${message.errorMessage ?? message.stopReason}`,
      retryable: isRetryableAssistantError(message),
    };
  }
  if (message.stopReason === "length") {
    return { error: "Summarization hit the token limit; the summary is incomplete", retryable: false };
  }
  if (message.content.some((part) => part.type === "toolCall")) {
    return { error: "Summarization attempted to call a tool", retryable: false };
  }
  const summary = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
  return summary.length === 0 ? { error: "Summarization produced no text", retryable: false } : { summary };
}
