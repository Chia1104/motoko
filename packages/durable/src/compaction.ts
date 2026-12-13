import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";

import { countOption, SUMMARY_PROMPT } from "@chia1104/motoko-core";

import type { Entry, LoggedEntry } from "./log.ts";
import { contextOf, messagesOf, messagesOfEntry, summaryMessage } from "./log.ts";

// Compaction as pi-durable's harness does it, so a session reads the same on either runtime: the same cut and the same
// transcript of what it summarizes, under core's prompts, which core's conformance suite holds every runtime to.

/**
 * The durable runtime's `compaction` option, pi-durable's compaction policy: `enabled` turns threshold and overflow
 * compaction on, `reserveTokens` is the room kept free for the answer, so a run compacts once its context passes the
 * model's window less it, and `keepRecentTokens` about how much of the newest context a summary keeps as it is.
 * `session.compact()` compacts whatever `enabled` says.
 */
export interface CompactionPolicy {
  readonly enabled: boolean;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
}

/** What the durable runtime's `compaction` defaults to, as pi-durable's harness does. */
export const COMPACTION_POLICY: CompactionPolicy = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };

/** The `compaction` option, each field left out given `COMPACTION_POLICY`'s. Throws a TypeError for a bad one. */
export function compactionOption(given: Partial<CompactionPolicy> | undefined): CompactionPolicy {
  const enabled = given?.enabled ?? COMPACTION_POLICY.enabled;
  if (typeof enabled !== "boolean") throw new TypeError("`compaction.enabled` must be a boolean");
  return {
    enabled,
    reserveTokens: countOption("compaction.reserveTokens", given?.reserveTokens, COMPACTION_POLICY.reserveTokens, 0),
    keepRecentTokens: countOption(
      "compaction.keepRecentTokens",
      given?.keepRecentTokens,
      COMPACTION_POLICY.keepRecentTokens,
      0,
    ),
  };
}

const TOOL_RESULT_CHARS = 2_000;

function startsContext(entries: readonly LoggedEntry[], index: number): boolean {
  const { entry } = entries[index]!;
  if (entry.type === "assistant") return messagesOfEntry(entry).length > 0;
  if (entry.type !== "user") return false;
  const next = entries.findIndex((logged, at) => at > index && logged.entry.type === "assistant");
  const until = next === -1 ? entries.length : next;
  return !entries.slice(index + 1, until).some(({ entry: later }) => later.type === "result");
}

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

export function planCompaction(
  log: readonly LoggedEntry[],
  keepRecentTokens: number,
): { readonly firstKept: number; readonly messages: readonly Message[] } | undefined {
  const { summary, entries } = contextOf(log);
  let total = 0;
  let reached = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    total += tokensOf(entries[index]!.entry);
    if (total >= keepRecentTokens) {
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
        case "user": {
          const text = textOf(message.content);
          return text.length > 0 ? [`[User]: ${text}`] : [];
        }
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
          if (text.length === 0) return [];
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

export function summaryPrompt(messages: readonly Message[], instructions?: string): UserMessage {
  const focus = instructions === undefined ? "" : `\n\nAdditional focus: ${instructions}`;
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<conversation>\n${serialize(messages)}\n</conversation>\n\n${SUMMARY_PROMPT}${focus}`,
      },
    ],
    timestamp: Date.now(),
  };
}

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
