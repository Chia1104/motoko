import { getCurrentSystemMessage, getToolStateChanges } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, SystemMessage, Tool, ToolCall, UserMessage } from "@earendil-works/pi-ai";

import {
  entryMessages,
  historyEvents,
  replyAnswer,
  storedChildren,
  summaryText,
  unansweredAnswer,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  InputApprovalRule,
  JsonObject,
  JsonValue,
  ResultPart,
  StartedDelegate,
} from "@chia1104/motoko-core";
import { UNKNOWN_TIER } from "@chia1104/motoko-wire";
import type {
  ChildSession,
  MotokoEvent,
  CompactionReason,
  StoredImage,
  RunEndReason,
  ToolEndStatus,
  Usage,
} from "@chia1104/motoko-wire";

/** An input the session took. A run starts at it, unless it joined the run going on. */
export interface UserEntry {
  readonly type: "user";
  readonly text: string;
  /** The images submitted with the text, which the model reads before it: by reference with an image store. */
  readonly images?: readonly StoredImage[];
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
  /** The app's view model of the input for clients, from `submit`, which its `user` event carries. */
  readonly details?: JsonObject;
  /** The tiers the input gates in its run, from `submit`. */
  readonly requiresApproval?: InputApprovalRule;
  /**
   * What the model reads after the input and the stream does not show: the context the runtime an import carried it
   * from kept with it.
   */
  readonly context?: readonly string[];
  /** Set for an ask, whose asker waits for the answer of the run it is in. */
  readonly ask?: true;
}

/** A run started on the context as it is, without a new message. */
export interface ContinueEntry {
  readonly type: "continue";
  readonly at: number;
  readonly submissionId: string;
  /** The reply the runtime an import carried it from gave the model in place of a request, which the model reads. */
  readonly answered?: AssistantMessage;
  /** The tiers the continue gates in its run besides those it carries on, from `continue`. */
  readonly requiresApproval?: InputApprovalRule;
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

/** The operator's decision on a call that waited. */
export interface DecisionEntry {
  readonly type: "decision";
  readonly toolCallId: string;
  readonly approved: boolean;
  readonly comment?: string;
  /** The app's `autoApprove` decided it, and no question came before it. */
  readonly auto?: true;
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
 * A delegate's call made its child sessions, owned by the call, in the order of its tasks. The call's later steps find
 * the children and what they were handed through it.
 */
export interface DelegateEntry {
  readonly type: "delegate";
  readonly toolCallId: string;
  readonly children: readonly ChildSession[];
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
export interface ResultEntry {
  readonly type: "result";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly status: ToolEndStatus;
  /** Images by reference with an image store. */
  readonly content: readonly ResultPart<StoredImage>[];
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

/** A result as the runtime wrote it before a result kept its content in order: its text, then its images. */
interface EarlierResult {
  readonly type: "result";
  readonly text: string;
  readonly images?: readonly StoredImage[];
}

/**
 * An entry a store gives back, as one is written now: a result written before a result kept its content in order, and
 * a delegate's entry written before a call could make several child sessions.
 */
export function current(logged: LoggedEntry): LoggedEntry {
  const { entry } = logged;
  if (entry.type === "delegate" && !("children" in entry)) {
    const earlier = entry as { readonly toolCallId: string; readonly sessionId: string; readonly agent: string };
    return {
      seq: logged.seq,
      entry: { type: "delegate", toolCallId: earlier.toolCallId, children: storedChildren(earlier) },
    };
  }
  if (entry.type !== "result" || "content" in entry) return logged;
  const { text, images = [], ...rest } = entry as Omit<ResultEntry, "content"> & EarlierResult;
  const content = [{ type: "text" as const, text }, ...images.map((image) => ({ type: "image" as const, ...image }))];
  return { seq: logged.seq, entry: { ...rest, content } };
}

export interface OpenCall {
  readonly call: ToolCall;
  /** The `seq` of the reply that made the call, which tells it from another round's call of the same id. */
  readonly round: number;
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
      readonly calls: readonly OpenCall[];
      /** The approval rules of the run's inputs, and of the run a `continue` carries on, which the gate adds. */
      readonly inputs: readonly InputApprovalRule[];
    };

const IDLE: Step = { kind: "idle" };

export const callsOf = (message: AssistantMessage): ToolCall[] =>
  message.stopReason === "toolUse" ? message.content.filter((part): part is ToolCall => part.type === "toolCall") : [];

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
  const round = logged[at]!.seq;
  const after = entries.slice(at + 1);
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
        round,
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
    return { kind: "tools", run, sequential: reply.sequential === true, calls, inputs: rulesOf(entries) };
  }
  const rounds = replies.filter((entry) => callsOf(entry.message).length > 0).length;
  const steeredThisRound = after.some((entry) => entry.type === "user" && entry.joined === "round");
  return { kind: "model", run, rounds, afterTools: true, steeredThisRound, continued };
}

/**
 * Whether the run's last round called the agent's `answer` alone, and every call of it ended `ok`: such a round ends the
 * run, as pi-durable ends one whose every call asks to terminate.
 */
export function answeredRound(agent: AgentDefinition, log: readonly LoggedEntry[], run: number): boolean {
  const name = agent.answer?.name;
  if (name === undefined) return false;
  const entries = log.filter(({ seq }) => seq >= run).map(({ entry }) => entry);
  const reply = entries.findLast((entry): entry is AssistantEntry => entry.type === "assistant");
  const calls = reply === undefined ? [] : callsOf(reply.message);
  if (calls.length === 0 || calls.some((call) => call.name !== name)) return false;
  const after = entries.slice(entries.lastIndexOf(reply!) + 1);
  return calls.every((call) =>
    after.some((entry) => entry.type === "result" && entry.toolCallId === call.id && entry.status === "ok"),
  );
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

/** The answer of the run that took `submissionId`, by `agent`, as the model or agent that waits for it reads it. */
export function answerOf(
  agent: AgentDefinition,
  log: readonly LoggedEntry[],
  submissionId: string,
  who: string,
): { readonly text: string; readonly isError: boolean; readonly data?: JsonValue } | undefined {
  const taken = log.findIndex(({ entry }) => entry.type === "user" && entry.submissionId === submissionId);
  if (taken === -1) return undefined;
  const run = log.slice(taken + 1).map(({ entry }) => entry);
  const end = run.findIndex((entry) => entry.type === "end");
  if (end === -1) return undefined;
  const ending = run[end] as EndEntry;
  const reply = run.slice(0, end).findLast((entry): entry is AssistantEntry => entry.type === "assistant");
  if (ending.reason === "done" && reply !== undefined) return { ...replyAnswer(agent, reply.message), isError: false };
  return unansweredAnswer(who, ending);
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
      return historyEvents({ ...entry, type: "approval" }, String(seq), describe);
    default:
      return historyEvents(entry, String(seq), describe);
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
