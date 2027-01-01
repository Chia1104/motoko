import { getCurrentSystemMessage, getToolStateChanges } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, SystemMessage, Tool, ToolCall, UserMessage } from "@earendil-works/pi-ai";

import {
  entryMessages,
  historyEvents,
  replyAnswer,
  RUN_COST_LIMIT_TEXT,
  summaryText,
  toolCallLimitText,
  unansweredAnswer,
  uniqueCallId,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  HistoryEntry,
  InputApprovalRule,
  JsonValue,
  RunAnswer,
  StartedDelegate,
} from "@chia1104/motoko-core";
import { UNKNOWN_TIER } from "@chia1104/motoko-wire";
import type { MotokoEvent, CompactionReason, StoredImage } from "@chia1104/motoko-wire";

/** A history entry's fields as core declares them, which the log's entry of the same type holds as they are. */
type HistoryOf<T extends HistoryEntry["type"]> = Extract<HistoryEntry<StoredImage>, { readonly type: T }>;

/** An input the session took. A run starts at it, unless it joined the run going on. */
export interface UserEntry extends HistoryOf<"user"> {
  /** The `submissionId` of the input it came from. */
  readonly submissionId: string;
  /** Set for an ask, whose asker waits for the answer of the run it is in. */
  readonly ask?: true;
}

/** A run started on the context as it is, without a new message. */
export interface ContinueEntry extends HistoryOf<"continue"> {
  readonly submissionId: string;
  /** The tiers the run it carries on gated, which its run gates too. */
  readonly carried?: InputApprovalRule;
}

/** A tool as a system entry declares it to the model, with the JSON text of its parameters' schema. */
export interface DeclaredTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: string;
}

/**
 * A change to what the model is told before the conversation: the agent's instructions and the tools it may call. The
 * first after the newest compaction, or the log's first, tells it all of them. It goes in with the reply of the request
 * that sent it, and the model reads it as pi-ai's system message (`messagesOf`).
 */
export interface SystemEntry {
  readonly type: "system";
  /** The agent's instructions, when they changed. */
  readonly instructions?: string;
  /**
   * The tools that are new or redefined. Their parameters are kept as text because a store may reorder an object's
   * keys, and the model must read them back as they were sent.
   */
  readonly toolsAdded?: readonly DeclaredTool[];
  /** The names of the tools that are gone or redefined. */
  readonly toolsRemoved?: readonly string[];
  readonly at: number;
}

/** A reply of the model, as pi-ai returned it. */
export interface AssistantEntry {
  readonly type: "assistant";
  readonly message: AssistantMessage;
  /**
   * Set when its calls run in call order: one of them was of a sequential tool the request offered. It is fixed as the
   * round starts, so a later change to the session's tools leaves the order alone.
   */
  readonly sequential?: true;
  /**
   * The session's `maxToolCalls` as its calls' round starts. It is fixed then, so a later change cannot end a call that
   * already runs, which the log does not show for a call that may run twice.
   */
  readonly maxToolCalls?: number;
  /**
   * Set when the run had cost the session's `maxRunCost` with this reply, so its calls do not run. It is fixed with the
   * reply for the same reason, since what the run's earlier child sessions spent may still grow.
   */
  readonly overCost?: true;
}

/**
 * A call that may not run twice started to run. A claim with no result after it is a call a crash or another worker cut
 * off, which then ends as interrupted instead of running again.
 */
export interface ClaimEntry {
  readonly type: "claim";
  readonly toolCallId: string;
}

/** A call's tool's `check` let it go on, so no later step checks it again. */
export interface CheckEntry {
  readonly type: "check";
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

/** A decision on a call: an operator's, or, with `auto`, the app's `autoApprove`, which no question came before. */
export type DecisionEntry = HistoryOf<"decision">;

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
 * A delegate's call made its child sessions, owned by the call, in the order of its tasks. The call's later steps find
 * the children and what they were handed through it.
 */
export interface DelegateEntry extends HistoryOf<"delegate"> {
  /** What the call started. An import leaves it out, as every call of a history ended. */
  readonly started?: StartedDelegate;
}

/** A reply reached a deferred call, which returns it. */
export interface ReplyEntry {
  readonly type: "reply";
  readonly toolCallId: string;
  readonly text: string;
  readonly isError: boolean;
}

/** How a call ended, and the text and images the model reads for it, in order. */
export type ResultEntry = HistoryOf<"result">;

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
export type EndEntry = HistoryOf<"end">;

export type Entry =
  | UserEntry
  | ContinueEntry
  | SystemEntry
  | AssistantEntry
  | CheckEntry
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

export interface OpenCall {
  /** The call, by its unique id. */
  readonly call: ToolCall;
  readonly checked: boolean;
  readonly asked: boolean;
  readonly decision?: DecisionEntry;
  readonly claimed: boolean;
  readonly defer?: DeferEntry;
  readonly waiting: boolean;
  readonly reply?: ReplyEntry;
  readonly delegate?: DelegateEntry;
}

export type Step =
  | { readonly kind: "idle" }
  | {
      readonly kind: "model";
      readonly run: number;
      readonly rounds: number;
      readonly afterTools: boolean;
      readonly steeredThisRound: boolean;
      readonly continued: boolean;
    }
  | {
      readonly kind: "tools";
      readonly run: number;
      /** Whether the round runs its calls in call order. */
      readonly sequential: boolean;
      /** The limits of the run that the round's calls are held to. */
      readonly limits: Pick<AssistantEntry, "maxToolCalls" | "overCost">;
      readonly calls: readonly OpenCall[];
      /** The approval rules of the run's inputs, and of the run a `continue` carries on, which the gate adds. */
      readonly inputs: readonly InputApprovalRule[];
    };

const IDLE: Step = { kind: "idle" };

export const callsOf = (message: AssistantMessage): ToolCall[] =>
  message.stopReason === "toolUse" ? message.content.filter((part): part is ToolCall => part.type === "toolCall") : [];

/** The calls of the reply the log holds at `seq`, by their unique ids. */
export const callsAt = (seq: number, message: AssistantMessage): ToolCall[] =>
  callsOf(message).map((call) => ({ ...call, id: uniqueCallId(seq, call.id) }));

/** The replies of run `run` in the log, each with its seq, and the child sessions its calls made. */
export function runSoFar(
  log: readonly LoggedEntry[],
  run: number,
): {
  readonly replies: readonly { readonly seq: number; readonly message: AssistantMessage }[];
  readonly children: readonly string[];
} {
  const entries = log.filter(({ seq }) => seq > run);
  return {
    replies: entries.flatMap(({ seq, entry }) => (entry.type === "assistant" ? [{ seq, message: entry.message }] : [])),
    children: entries.flatMap(({ entry }) =>
      entry.type === "delegate" ? entry.children.map(({ sessionId }) => sessionId) : [],
    ),
  };
}

/**
 * The calls of run `run` past its `limits`, by their unique ids, each with what the model reads in place of its result:
 * the calls after the first `maxToolCalls`, and the newest reply's when it is `overCost`. Calls of `answer`, the name of
 * the agent's own `answer` tool, neither count nor stop.
 */
export function callsPast(
  log: readonly LoggedEntry[],
  run: number,
  { maxToolCalls, overCost }: Extract<Step, { kind: "tools" }>["limits"],
  answer: string | undefined,
): ReadonlyMap<string, string> {
  if (maxToolCalls === undefined && overCost === undefined) return new Map();
  const rounds = runSoFar(log, run).replies.map(({ seq, message }) =>
    callsAt(seq, message).filter(({ name }) => name !== answer),
  );
  return new Map([
    ...(overCost === true ? (rounds.at(-1) ?? []) : []).map(({ id }) => [id, RUN_COST_LIMIT_TEXT] as const),
    ...(maxToolCalls === undefined ? [] : rounds.flat().slice(maxToolCalls)).map(
      ({ id }) => [id, toolCallLimitText(maxToolCalls!)] as const,
    ),
  ]);
}

export const startsRun = (entry: Entry) =>
  entry.type === "continue" || (entry.type === "user" && entry.joined === undefined);

/** The approval rules a run's entries hold: its inputs', and those a `continue` it started at carries on and adds. */
const rulesOf = (entries: readonly Entry[]): InputApprovalRule[] =>
  entries.flatMap((entry) => {
    if (entry.type === "user") return entry.requiresApproval === undefined ? [] : [entry.requiresApproval];
    if (entry.type !== "continue") return [];
    return [entry.carried, entry.requiresApproval].filter((rule) => rule !== undefined);
  });

/**
 * The tiers the newest run of `log` gated through its inputs, which a `continue` that carries it on gates too, or
 * `undefined` for none.
 */
export function carriedRule(log: readonly LoggedEntry[]): InputApprovalRule | undefined {
  const start = log.findLastIndex(({ entry }) => startsRun(entry));
  if (start === -1) return undefined;
  const tiers = new Set(rulesOf(log.slice(start).map(({ entry }) => entry)).flatMap(({ add }) => add));
  return tiers.size === 0 ? undefined : { add: [...tiers] };
}

export function openRun(log: readonly LoggedEntry[]): number | undefined {
  const start = log.findLastIndex(({ entry }) => startsRun(entry));
  if (start === -1 || log.slice(start).some(({ entry }) => entry.type === "end")) return undefined;
  return log[start]!.seq;
}

export function nextStep(log: readonly LoggedEntry[]): Step {
  const run = openRun(log);
  if (run === undefined) return IDLE;
  const logged = log.filter(({ seq }) => seq >= run);
  const entries = logged.map(({ entry }) => entry);
  const continued = entries[0]?.type === "continue";
  const replies = entries.filter((entry): entry is AssistantEntry => entry.type === "assistant");
  const reply = replies.at(-1);
  if (reply === undefined)
    return { kind: "model", run, rounds: 0, afterTools: false, steeredThisRound: false, continued };
  const at = entries.lastIndexOf(reply);
  const after = entries.slice(at + 1);
  const ended = new Set(after.flatMap((entry) => (entry.type === "result" ? [entry.toolCallId] : [])));
  const calls = callsAt(logged[at]!.seq, reply.message)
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
        checked: of("check") !== undefined,
        asked: of("ask") !== undefined,
        ...(decision !== undefined && { decision }),
        claimed: of("claim") !== undefined,
        ...(defer !== undefined && { defer }),
        waiting: of("wait") !== undefined,
        ...(reply !== undefined && { reply }),
        ...(delegate !== undefined && { delegate }),
      };
    });
  if (calls.length > 0) {
    const { sequential = false, maxToolCalls, overCost } = reply;
    return {
      kind: "tools",
      run,
      sequential,
      limits: { ...(maxToolCalls !== undefined && { maxToolCalls }), ...(overCost !== undefined && { overCost }) },
      calls,
      inputs: rulesOf(entries),
    };
  }
  const rounds = replies.filter((entry) => callsOf(entry.message).length > 0).length;
  const steeredThisRound = after.some((entry) => entry.type === "user" && entry.joined === "round");
  return { kind: "model", run, rounds, afterTools: true, steeredThisRound, continued };
}

export const summaryMessage = ({ summary, at }: CompactionEntry): UserMessage => ({
  role: "user",
  content: [{ type: "text", text: summaryText(summary) }],
  timestamp: at,
});

/**
 * The newest compaction's summary and the entries the model reads after it: those it kept, but for the system entries
 * before it, as the first system entry after it tells everything again.
 */
export function contextOf(log: readonly LoggedEntry[]): {
  readonly summary?: CompactionEntry;
  readonly entries: readonly LoggedEntry[];
} {
  const at = log.findLastIndex(({ entry }) => entry.type === "compaction");
  const newest = at === -1 ? undefined : log[at]!;
  const summary = newest?.entry as CompactionEntry | undefined;
  const entries = log.filter(
    ({ seq, entry }) =>
      entry.type !== "compaction" &&
      (newest === undefined || (seq >= summary!.firstKept && (entry.type !== "system" || seq > newest.seq))),
  );
  return { ...(summary !== undefined && { summary }), entries };
}

/** The messages the model reads of an entry: an input, a reply and a result as any history entry, as core reads one. */
export function messagesOfEntry(entry: Entry): Message[] {
  switch (entry.type) {
    case "system":
      return [systemMessageOf(entry)];
    case "user":
    case "continue":
    case "assistant":
    case "result":
      return entryMessages(entry);
    default:
      return [];
  }
}

/** The section of the system prompt that holds the agent's instructions, as in motoko-pi. */
const INSTRUCTIONS = "runtime:agent";

function systemMessageOf(entry: SystemEntry): SystemMessage {
  return {
    role: "system",
    content: "",
    ...(entry.instructions !== undefined && { sections: { [INSTRUCTIONS]: entry.instructions } }),
    ...(entry.toolsRemoved !== undefined && { toolsRemoved: entry.toolsRemoved.map((name) => ({ name })) }),
    ...(entry.toolsAdded !== undefined && {
      toolsAdded: entry.toolsAdded.map(({ name, description, parameters }) => ({
        name,
        description,
        parameters: JSON.parse(parameters) as object,
      })),
    }),
    timestamp: entry.at,
  };
}

/**
 * What the model reads: the system entries as pi-ai's system messages, the newest compaction's summary and the messages
 * of the entries it kept.
 */
export function messagesOf(log: readonly LoggedEntry[]): Message[] {
  const { summary, entries } = contextOf(log);
  // The first system entry tells everything. It leads although the run's input comes before it in the log, and so do
  // the messages a compaction kept: a provider reads only a leading system message as the prompt and tools, and a
  // later tool change would otherwise rewrite the request's tools and lose its cached prefix.
  const first = entries.map(({ entry }) => entry).find((entry): entry is SystemEntry => entry.type === "system");
  return [
    ...(first === undefined ? [] : [systemMessageOf(first)]),
    ...(summary === undefined ? [] : [summaryMessage(summary)]),
    ...entries.flatMap(({ entry }) => (entry === first ? [] : messagesOfEntry(entry))),
  ];
}

/**
 * The system entry that brings what the log tells the model to the agent's `instructions` and `tools`, or `undefined`
 * when it tells them already. After a compaction with no system entry since, or in a log without one, that is all of
 * them, even no instructions and no tools, so a later change goes after what the model read. Otherwise it holds only
 * what changed: the instructions when they differ, and the tools pi-ai's `getToolStateChanges` finds new, gone or
 * redefined. A tool keeps its place unless it is redefined, so the same tools in another order change nothing.
 */
export function systemChange(
  log: readonly LoggedEntry[],
  instructions: string,
  tools: readonly Tool[],
  at: number,
): SystemEntry | undefined {
  const told = getCurrentSystemMessage(messagesOf(log));
  const changed = instructions !== told?.sections?.[INSTRUCTIONS];
  const { toolsAdded, toolsRemoved } = getToolStateChanges(told?.toolsAdded ?? [], tools);
  if (!changed && toolsAdded.length === 0 && toolsRemoved.length === 0) return undefined;
  return {
    type: "system",
    ...(changed && { instructions }),
    ...(toolsRemoved.length > 0 && { toolsRemoved: toolsRemoved.map(({ name }) => name) }),
    ...(toolsAdded.length > 0 && {
      toolsAdded: toolsAdded.map(({ name, description, parameters }) => ({
        name,
        description,
        parameters: JSON.stringify(parameters),
      })),
    }),
    at,
  };
}

export const clip = (text: string, max = 500) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The answer of the run that took `submissionId`, by `agent`, as the model or agent that waits for it reads it. */
export function answerOf(
  agent: AgentDefinition,
  log: readonly LoggedEntry[],
  submissionId: string,
  who: string,
): (RunAnswer & { readonly data?: JsonValue }) | undefined {
  const taken = log.findIndex(({ entry }) => entry.type === "user" && entry.submissionId === submissionId);
  if (taken === -1) return undefined;
  const run = log.slice(taken + 1).map(({ entry }) => entry);
  const end = run.findIndex((entry) => entry.type === "end");
  if (end === -1) return undefined;
  const { reason, code, error } = run[end] as EndEntry;
  const reply = run.slice(0, end).findLast((entry): entry is AssistantEntry => entry.type === "assistant");
  if (reason === "done" && reply !== undefined) return { ...replyAnswer(agent, reply.message), isError: false };
  // A run ends as done only at a reply.
  return unansweredAnswer(who, { reason: reason === "done" ? "error" : reason, code, error });
}

/**
 * The events an entry shows the session's stream. An entry of the conversation shows what any history entry does, as
 * core shows one, and one of how the runtime worked shows nothing but a deferred call's wait.
 */
export function eventsOf(agent: AgentDefinition, { seq, entry }: LoggedEntry): MotokoEvent[] {
  const describe = (name: string) => {
    const tool = agent.tool(name) ?? (name === agent.answer?.name ? agent.answer : undefined);
    return { label: tool?.label ?? name, tier: tool?.tier ?? UNKNOWN_TIER };
  };
  switch (entry.type) {
    case "system":
    case "check":
    case "claim":
    case "defer":
    case "reply":
      return [];
    case "wait":
      return [{ type: "reply:wait", toolCallId: entry.toolCallId, until: entry.until }];
    case "ask":
      return historyEvents({ ...entry, type: "approval" }, seq, describe);
    default:
      return historyEvents(entry, seq, describe);
  }
}

/**
 * pi-ai stores no code on a failed reply, only its text, and this text is the only trace that the request found no
 * credential for its provider.
 */
const modelErrorCode = (error: string | undefined) =>
  error?.startsWith("Provider is not configured: ") === true ? "no_credentials" : "model_error";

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
