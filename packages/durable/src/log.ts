import type { AssistantMessage, Message, ToolCall, UserMessage } from "@earendil-works/pi-ai";

import type { AgentDefinition, JsonObject, JsonValue } from "@chia1104/motoko-core";
import { UNKNOWN_TIER } from "@chia1104/motoko-wire";
import type {
  AgentWireEvent,
  AgentWireEventOf,
  CompactionReason,
  RunEndReason,
  ToolEndStatus,
  Usage,
} from "@chia1104/motoko-wire";

// A session is one log of entries, numbered from 1 in commit order. What the model reads and what a client sees both
// derive from it, so a reader that replays the log and one that followed it live fold to the same view.

/** An input the session took. A run starts at it, unless it joined the run going on. */
export interface UserEntry {
  readonly type: "user";
  readonly text: string;
  readonly at: number;
  /** The `submissionId` of the input it came from. */
  readonly submissionId: string;
  /**
   * How it joined the run going on: with the input the run started at, or after one of the run's tool rounds, as a
   * steer. Absent for the input a run started at.
   */
  readonly joined?: "start" | "round";
  /** The app's, from `submit`. */
  readonly metadata?: JsonObject;
  /** Set for an ask, whose asker waits for the answer of the run it is in. */
  readonly ask?: true;
}

/** A run started on the context as it is, without a new message. */
export interface ContinueEntry {
  readonly type: "continue";
  readonly at: number;
  readonly submissionId: string;
}

/** A reply of the model, as pi-ai returned it. */
export interface AssistantEntry {
  readonly type: "assistant";
  readonly message: AssistantMessage;
}

/**
 * A call that may not run twice started to run. A claim with no result after it is a call a crash or another worker cut
 * off, which then ends as interrupted instead of running again.
 */
export interface ClaimEntry {
  readonly type: "claim";
  readonly toolCallId: string;
}

/** A gated call waits for an operator's decision. */
export interface AskEntry {
  readonly type: "ask";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly tier: string;
  /** The arguments the call runs with once approved. */
  readonly args: ToolCall["arguments"];
}

/** The operator's decision on a call that waited. */
export interface DecisionEntry {
  readonly type: "decision";
  readonly toolCallId: string;
  readonly approved: boolean;
  readonly comment?: string;
}

/**
 * A deferred call's reply address and deadline, fixed before its `start` runs, so every run of `start` hands out the
 * same address.
 */
export interface DeferEntry {
  readonly type: "defer";
  readonly toolCallId: string;
  readonly token: string;
  /** The deadline in epoch milliseconds. */
  readonly until: number;
}

/** A deferred call's `start` returned, so the call waits for its reply. */
export interface WaitEntry {
  readonly type: "wait";
  readonly toolCallId: string;
  readonly until: number;
}

/**
 * A delegate's call made its child session, owned by the call, which runs `agent`. The call's later steps find the
 * child through it.
 */
export interface DelegateEntry {
  readonly type: "delegate";
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly agent: string;
}

/** A reply reached a deferred call, which returns it. */
export interface ReplyEntry {
  readonly type: "reply";
  readonly toolCallId: string;
  readonly text: string;
  readonly isError: boolean;
}

/** How a call ended, and the text the model reads for it. */
export interface ResultEntry {
  readonly type: "result";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly status: ToolEndStatus;
  readonly text: string;
  readonly details?: JsonValue;
  readonly at: number;
}

/**
 * A summary took the place of the entries before `firstKept` in what the model reads. The log keeps them, and a later
 * compaction folds this summary into its own.
 */
export interface CompactionEntry {
  readonly type: "compaction";
  readonly summary: string;
  /** The seq of the first entry the model still reads after the summary. */
  readonly firstKept: number;
  readonly reason: CompactionReason;
  readonly at: number;
}

/** The run ended. */
export interface EndEntry {
  readonly type: "end";
  readonly reason: RunEndReason;
  readonly code?: string;
  readonly error?: string;
  readonly at: number;
}

export type Entry =
  | UserEntry
  | ContinueEntry
  | AssistantEntry
  | AskEntry
  | DecisionEntry
  | ClaimEntry
  | DeferEntry
  | DelegateEntry
  | WaitEntry
  | ReplyEntry
  | ResultEntry
  | CompactionEntry
  | EndEntry;

/** An entry as a store holds it: its place in the session's log, from 1. */
export interface LoggedEntry {
  readonly seq: number;
  readonly entry: Entry;
}

/** A call of the run's newest reply that has not ended, and how far it got. */
export interface OpenCall {
  readonly call: ToolCall;
  /** It waits, or waited, for an operator's decision. */
  readonly asked: boolean;
  readonly decision?: DecisionEntry;
  /** It started to run and never ended. */
  readonly claimed: boolean;
  /** A deferred call's reply address, once fixed. */
  readonly defer?: DeferEntry;
  /** A deferred call's `start` returned. */
  readonly waiting: boolean;
  /** The reply that reached a deferred call. */
  readonly reply?: ReplyEntry;
  /** A delegate's call's child session, once made. */
  readonly delegate?: DelegateEntry;
}

/** What a session does next, as its log says. */
export type Step =
  /** No run is going. */
  | { readonly kind: "idle" }
  /**
   * The run asks the model. `rounds` is how many tool rounds it ran, `afterTools` says one just ended, `steered` says a
   * steer joined since, and `continued` says a `continue` started the run.
   */
  | {
      readonly kind: "model";
      readonly run: number;
      readonly rounds: number;
      readonly afterTools: boolean;
      readonly steered: boolean;
      readonly continued: boolean;
    }
  /** The calls of the run's newest reply that have not ended, in the order the model made them. */
  | { readonly kind: "tools"; readonly run: number; readonly calls: readonly OpenCall[] };

const IDLE: Step = { kind: "idle" };

export const callsOf = (message: AssistantMessage): ToolCall[] =>
  message.stopReason === "toolUse" ? message.content.filter((part): part is ToolCall => part.type === "toolCall") : [];

/** Whether an entry starts a run. */
export const startsRun = (entry: Entry) =>
  entry.type === "continue" || (entry.type === "user" && entry.joined === undefined);

/** The seq of the entry that started the run going on, or `undefined` while none is. */
export function openRun(log: readonly LoggedEntry[]): number | undefined {
  const start = log.findLastIndex(({ entry }) => startsRun(entry));
  if (start === -1 || log.slice(start).some(({ entry }) => entry.type === "end")) return undefined;
  return log[start]!.seq;
}

/** The next step of a session whose whole log is `log`. */
export function nextStep(log: readonly LoggedEntry[]): Step {
  const run = openRun(log);
  if (run === undefined) return IDLE;
  const entries = log.filter(({ seq }) => seq >= run).map(({ entry }) => entry);
  const continued = entries[0]?.type === "continue";
  const replies = entries.filter((entry): entry is AssistantEntry => entry.type === "assistant");
  const reply = replies.at(-1);
  if (reply === undefined) return { kind: "model", run, rounds: 0, afterTools: false, steered: false, continued };
  const after = entries.slice(entries.lastIndexOf(reply) + 1);
  const ended = new Set(after.flatMap((entry) => (entry.type === "result" ? [entry.toolCallId] : [])));
  const calls = callsOf(reply.message)
    .filter((call) => !ended.has(call.id))
    .map((call): OpenCall => {
      const of = (type: Entry["type"]) =>
        after.find((entry) => entry.type === type && "toolCallId" in entry && entry.toolCallId === call.id);
      const decision = of("decision") as DecisionEntry | undefined;
      const defer = of("defer") as DeferEntry | undefined;
      const reply = of("reply") as ReplyEntry | undefined;
      const delegate = of("delegate") as DelegateEntry | undefined;
      return {
        call,
        asked: of("ask") !== undefined,
        ...(decision !== undefined && { decision }),
        claimed: of("claim") !== undefined,
        ...(defer !== undefined && { defer }),
        waiting: of("wait") !== undefined,
        ...(reply !== undefined && { reply }),
        ...(delegate !== undefined && { delegate }),
      };
    });
  if (calls.length > 0) return { kind: "tools", run, calls };
  const rounds = replies.filter((entry) => callsOf(entry.message).length > 0).length;
  // A tool round takes one steer, which its next request reads before the round after it takes another.
  const steered = after.some((entry) => entry.type === "user" && entry.joined === "round");
  return { kind: "model", run, rounds, afterTools: true, steered, continued };
}

const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

/** What the model reads in place of the entries a compaction summarized, as pi-durable places it. */
export const summaryMessage = ({ summary, at }: CompactionEntry): UserMessage => ({
  role: "user",
  content: [{ type: "text", text: `${SUMMARY_PREFIX}${summary}${SUMMARY_SUFFIX}` }],
  timestamp: at,
});

/** The newest compaction of a log, and the entries the model reads after its summary. */
export function contextOf(log: readonly LoggedEntry[]): {
  readonly summary?: CompactionEntry;
  readonly entries: readonly LoggedEntry[];
} {
  const newest = log.findLast(({ entry }) => entry.type === "compaction")?.entry as CompactionEntry | undefined;
  const entries = log.filter(
    ({ seq, entry }) => entry.type !== "compaction" && (newest === undefined || seq >= newest.firstKept),
  );
  return { ...(newest !== undefined && { summary: newest }), entries };
}

/** What the model reads of one entry. */
export function messagesOfEntry(entry: Entry): Message[] {
  switch (entry.type) {
    case "user":
      return [{ role: "user", content: entry.text, timestamp: entry.at }];
    case "assistant":
      // A failed or cut-off reply may hold calls that never ended, which no provider takes back.
      return entry.message.stopReason === "error" || entry.message.stopReason === "aborted" ? [] : [entry.message];
    case "result":
      return [
        {
          role: "toolResult",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          content: [{ type: "text", text: entry.text }],
          isError: entry.status !== "ok",
          timestamp: entry.at,
        },
      ];
    default:
      return [];
  }
}

/** What the model reads of a session: the newest summary, if any, then the messages it kept, in order. */
export function messagesOf(log: readonly LoggedEntry[]): Message[] {
  const { summary, entries } = contextOf(log);
  return [
    ...(summary === undefined ? [] : [summaryMessage(summary)]),
    ...entries.flatMap(({ entry }) => messagesOfEntry(entry)),
  ];
}

export const clip = (text: string, max = 500) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** A reply's usage, as the wire carries it. */
export function usageOf({ usage }: AssistantMessage): Usage | undefined {
  if (usage === undefined) return undefined;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.cost?.total !== undefined && { cost: usage.cost.total }),
  };
}

/** The text and the thinking of a reply. */
export function replyText(message: AssistantMessage): { text: string; thinking: string } {
  let text = "";
  let thinking = "";
  for (const part of message.content) {
    if (part.type === "text") text += part.text;
    else if (part.type === "thinking") thinking += part.thinking;
  }
  return { text, thinking };
}

/**
 * What the run that took the input `submissionId` answered, once it ended: its last reply's text, or why it has none,
 * as an error that names the agent as `who`. Undefined while the input waits or its run goes on.
 */
export function answerOf(
  log: readonly LoggedEntry[],
  submissionId: string,
  who: string,
): { readonly text: string; readonly isError: boolean } | undefined {
  const taken = log.findIndex(({ entry }) => entry.type === "user" && entry.submissionId === submissionId);
  if (taken === -1) return undefined;
  const run = log.slice(taken + 1).map(({ entry }) => entry);
  const end = run.findIndex((entry) => entry.type === "end");
  if (end === -1) return undefined;
  const ending = run[end] as EndEntry;
  const reply = run.slice(0, end).findLast((entry): entry is AssistantEntry => entry.type === "assistant");
  if (ending.reason === "done" && reply !== undefined) return { text: replyText(reply.message).text, isError: false };
  const detail = ending.error === undefined ? "" : `: ${ending.error}`;
  return { text: `${who} ended without an answer (${ending.reason}${detail}).`, isError: true };
}

function assistantEnd(seq: number, message: AssistantMessage): AgentWireEventOf<"assistant:end"> {
  const { text, thinking } = replyText(message);
  const usage = usageOf(message);
  return {
    type: "assistant:end",
    messageId: String(seq),
    text,
    ...(thinking.length > 0 && { thinking }),
    stopReason: message.stopReason,
    ...(message.errorMessage !== undefined && { error: clip(message.errorMessage) }),
    ...(usage !== undefined && { usage }),
    at: message.timestamp,
  };
}

/** The wire events of one entry, which a replay and a live reader both get. */
export function eventsOf(agent: AgentDefinition, { seq, entry }: LoggedEntry): AgentWireEvent[] {
  switch (entry.type) {
    case "user":
      return [
        ...(entry.joined === undefined ? [{ type: "run:start" } as const] : []),
        {
          type: "user",
          messageId: String(seq),
          text: entry.text,
          at: entry.at,
          ...(entry.joined === "round" && { steer: true as const }),
        },
      ];
    case "continue":
      return [{ type: "run:start" }];
    case "assistant":
      return [
        assistantEnd(seq, entry.message),
        ...callsOf(entry.message).map((call): AgentWireEvent => {
          const tool = agent.tool(call.name);
          return {
            type: "tool:start",
            toolCallId: call.id,
            toolName: call.name,
            label: tool?.label ?? call.name,
            tier: tool?.tier ?? UNKNOWN_TIER,
            args: call.arguments,
          };
        }),
      ];
    case "ask":
      return [
        {
          type: "approval:request",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          tier: entry.tier,
          args: entry.args,
        },
      ];
    case "decision":
      return [
        {
          type: "approval:resolved",
          toolCallId: entry.toolCallId,
          approved: entry.approved,
          ...(entry.comment !== undefined && { comment: entry.comment }),
        },
      ];
    case "claim":
    case "defer":
    case "reply":
      return [];
    case "wait":
      return [{ type: "reply:wait", toolCallId: entry.toolCallId, until: entry.until }];
    case "delegate":
      return [
        {
          type: "tool:update",
          toolCallId: entry.toolCallId,
          details: { sessionId: entry.sessionId, agent: entry.agent },
        },
      ];
    case "compaction":
      return [{ type: "session:compacted", messageId: String(seq), summary: entry.summary, at: entry.at }];
    case "result":
      return [
        {
          type: "tool:end",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          status: entry.status,
          ...(entry.status === "error" && { error: clip(entry.text) }),
          ...(entry.details !== undefined && { details: entry.details }),
        },
      ];
    case "end":
      return [
        {
          type: "run:end",
          reason: entry.reason,
          ...(entry.code !== undefined && { code: entry.code }),
          ...(entry.error !== undefined && { error: entry.error }),
        },
      ];
  }
}

/**
 * pi-ai stores no code on a failed reply, only its text, and this text is the only trace that the request found no
 * credential for its provider.
 */
const modelErrorCode = (error: string | undefined) =>
  error?.startsWith("Provider is not configured: ") === true ? "no_credentials" : "model_error";

/** How a reply ends its run, or `undefined` for one whose tool calls the run carries on with. */
export function endOf(message: AssistantMessage): Omit<EndEntry, "type" | "at"> | undefined {
  switch (message.stopReason) {
    case "toolUse":
      return callsOf(message).length > 0 ? undefined : { reason: "done" };
    case "error":
      return {
        reason: "error",
        code: modelErrorCode(message.errorMessage),
        ...(message.errorMessage !== undefined && { error: clip(message.errorMessage) }),
      };
    case "aborted":
      return { reason: "aborted", code: "aborted" };
    default:
      return { reason: "done" };
  }
}
