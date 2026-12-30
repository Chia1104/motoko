import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";

import type {
  Cursor,
  Image,
  ReplyAddress,
  RunEndReason,
  RunStatus,
  Spent,
  StreamItem,
  WithdrawnInput,
} from "@chia1104/motoko-wire";

import type { AgentDefinition, ModelRef } from "./agent.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import type { StorageScope } from "./scope.ts";
import type { ImportResult, InstanceSnapshot } from "./snapshot.ts";
import type { StateReader } from "./state.ts";

/**
 * What `modelsFor` resolves for a scope: the pi-ai model access of that one instance, or a function returning the
 * current one. It may be async.
 */
export type ModelsResolver = (scope: StorageScope) => ModelsSource | Promise<ModelsSource>;

/** pi-ai model access, or a function that returns the current one at each use. */
export type ModelsSource = Models | (() => Models);

/**
 * The agent's tools a session may use: exactly these, by name, or every one but those in `remove`. It chooses only
 * among the agent's own tools. A tool the runtime adds besides them, such as one of motoko-pi's app extensions, stays
 * on whatever it says.
 */
export type ToolSelection = readonly string[] | { readonly remove: readonly string[] };

/**
 * Which calls of a session wait for an operator's decision: exactly the calls of tools whose tier is listed, or what
 * the agent's policy gates, with the tiers in `add` gated as well and those in `remove` not.
 */
export type ApprovalRule =
  | readonly string[]
  | { readonly add?: readonly string[]; readonly remove?: readonly string[] };

/**
 * The tiers whose calls an input gates as well, in the run that takes it: `add` lists them. An input only adds to what
 * waits for a decision, so it takes no `remove`.
 */
export interface InputApprovalRule {
  readonly add: readonly string[];
}

/** A call the approval gate holds, as the app's `autoApprove` reads it. */
export interface ApprovalCall {
  /** The instance the call runs in. */
  readonly scope: StorageScope;
  readonly sessionId: string;
  /** The session's metadata, as `createSession` or `configure` set it. A delegate's child session has none. */
  readonly metadata?: JsonObject;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly tier: string;
  /** The arguments the call runs with, which an operator would be asked about. */
  readonly args: JsonObject;
  /** For a nested call, as a code mode script makes, the call that made it, which may be a nested call too. */
  readonly parentToolCallId?: string;
  /** Reads the session's states, such as one its tools keep of the pages its searches found. */
  readonly state: StateReader;
  /** Aborts when the check is no longer wanted, because the run stopped or the instance closes. */
  readonly signal: AbortSignal;
}

/**
 * Decides a call that the session's rule or the agent's policy gates, before an operator is asked: `true` lets it run,
 * approved as `auto`, and `false` asks the operator. A throw or rejection asks the operator too. A call an input's
 * `requiresApproval` gates always waits for the operator, and this is never asked about it. The runtime asks it once a
 * call, again only after a crash cut it off.
 */
export type AutoApprove = (call: ApprovalCall) => boolean | Promise<boolean>;

export interface ApprovalDecision {
  readonly toolCallId: string;
  readonly approved: boolean;
  /**
   * When the operator declines the call, the model reads it in the call's result, as `This call was declined: <comment>`.
   * Without one, or with a blank one, the result is `This call was declined.`
   */
  readonly comment?: string;
}

export interface ApprovalOutcome {
  readonly toolCallId: string;
  readonly outcome: "applied" | "already_decided";
}

export interface ReplyInput {
  readonly toolCallId: string;
  readonly token: string;
  /** What the call returns, which the model reads. */
  readonly text: string;
  /** Whether the call returns an error result. Default: false. */
  readonly isError?: boolean;
}

export interface ReplyResult {
  readonly outcome: "applied" | "already_replied";
}

/**
 * Why an input has no answer: the `reason` of the `run:end` of the run that took it, or `withdrawn` for an input
 * withdrawn, or dropped with an aborted run, before a run took it.
 */
export type UnansweredReason = Exclude<RunEndReason, "done"> | "withdrawn";

/** What whoever waited for another agent's run gets of it: a delegate for a sub-agent's, or an asker for an ask's. */
export interface RunAnswer {
  /** The answer, or, with `isError`, why the run ended without one, in words a model may read. */
  readonly text: string;
  readonly isError: boolean;
  /** Always set with `isError`, and absent without it: why there is no answer, as `wait` says it. */
  readonly reason?: UnansweredReason;
  /** The code of the run's `run:end`, such as `model_error` or `turn_limit`, when it has one. */
  readonly code?: string;
}

/** An ask's answer, on its way to the address the asker gave. */
export interface OutgoingReply extends RunAnswer {
  readonly to: ReplyAddress;
}

/** Resolves once the reply landed or was refused for good; rejects to be called again later. */
export type DeliverReply = (reply: OutgoingReply, signal: AbortSignal) => Promise<void>;

export interface SessionInfo {
  readonly id: string;
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  /** Milliseconds since the epoch of its creation or of the last `submit` or `continue` it admitted. An ask leaves it. */
  readonly updatedAt: number;
  /**
   * The name `rename` gave it, or else the start of the first message submitted to it, on one line and up to 100
   * characters. Absent before either.
   */
  readonly title?: string;
  /** The app's, as `createSession` or `configure` set it, such as what a list of sessions files it under. */
  readonly metadata?: JsonObject;
  /**
   * What the session was doing when the call answered, as its view's `status` folds it: `running` while a run goes on,
   * `awaiting_approval` while a call of the run waits for a decision, else `idle`. A call of one of its child sessions
   * that waits for a decision makes it `awaiting_approval` too. It does not change as the session goes on: the session's
   * events follow it.
   */
  readonly status: RunStatus;
}

/**
 * How much a session may spend on model requests, its child sessions' included, before it takes no more input: a cost
 * in the providers' currency units, and tokens, every token a provider counted. A run under way when the session reaches
 * it goes on to its end; `maxTurns` bounds one run.
 */
export interface SessionBudget {
  readonly maxCost?: number;
  readonly maxTokens?: number;
}

export interface SessionOptions {
  /** It defaults to the agent's model, else the runtime's `defaultModel`. */
  readonly model?: ModelRef;
  /** How hard the model thinks. It defaults to the runtime's level. */
  readonly thinkingLevel?: ModelThinkingLevel;
  /**
   * The most tool rounds one run takes. The round that reaches it runs its tools, then the run ends without an answer
   * as `turn_limit`. It is an integer of 1 or more. By default there is no limit.
   */
  readonly maxTurns?: number;
  /**
   * The most tool calls one run makes, in the order the model made them. A call past it does not run and asks no
   * operator: it ends with an error that tells the model to answer with what it has. The run goes on, so `maxTurns` is
   * what ends one that calls on all the same. The agent's `answer` and the nested calls a tool makes do not count. It is
   * an integer of 1 or more. By default there is no limit.
   */
  readonly maxToolCalls?: number;
  /**
   * How much one run may cost, in the providers' currency units, before it has to answer. Each reply is held to it: once
   * the run's replies, that one included, and the sub-agents of its earlier calls cost this much, the reply's calls do
   * not run and ask no operator, as past `maxToolCalls`. So a run goes over it by its last replies and what its
   * sub-agents spend at once, and `maxTurns` is what ends one that calls on all the same. A model without prices costs
   * nothing. It is a finite number above 0. By default there is no limit.
   */
  readonly maxRunCost?: number;
  /**
   * The agent's tools the session may use. By default it may use all of them. It leaves alone a tool the runtime adds
   * besides the agent's, such as one of motoko-pi's app extensions.
   */
  readonly tools?: ToolSelection;
  /** Which of the session's calls wait for approval. By default the agent's policy decides. */
  readonly requiresApproval?: ApprovalRule;
  /** How much it may spend. By default there is no limit. */
  readonly budget?: SessionBudget;
  /**
   * The app's JSON object, which `listSessions` hands back with the session, such as the project it belongs to.
   * Every listing reads all of it, so keep it small.
   */
  readonly metadata?: JsonObject;
  /**
   * An idempotency key. Creating with the same one again returns the session it made, as it is, whatever the other
   * options say, for as long as that session is not deleted.
   */
  readonly requestId?: string;
}

/**
 * A change to what a session runs with. A field left out keeps its value, and `null` puts back the agent's. For
 * `model`, `null` puts back the model a new session gets, which is the agent's or else the runtime's `defaultModel`.
 * For `thinkingLevel`, `maxTurns`, `maxToolCalls` and `maxRunCost`, it puts back the runtime's default.
 */
export interface SessionChange {
  readonly model?: ModelRef | null;
  readonly thinkingLevel?: ModelThinkingLevel | null;
  readonly maxTurns?: number | null;
  readonly maxToolCalls?: number | null;
  readonly maxRunCost?: number | null;
  readonly tools?: ToolSelection | null;
  readonly requiresApproval?: ApprovalRule | null;
  /** Replaces the budget whole. `null` takes it away. */
  readonly budget?: SessionBudget | null;
  /** Replaces the app's metadata whole. `null` takes it away. */
  readonly metadata?: JsonObject | null;
}

/**
 * What an input changes in what its session runs with, as `configure` changes it. A field left out keeps its value, and
 * `null` puts back the default.
 */
export type InputChange = Pick<
  SessionChange,
  "model" | "thinkingLevel" | "maxTurns" | "maxToolCalls" | "maxRunCost" | "tools"
>;

/** What a session runs with now. */
export interface SessionSettings {
  readonly model: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  /** The most tool rounds one run takes. When absent, there is no limit. */
  readonly maxTurns?: number;
  /** The most tool calls one run makes. When absent, there is no limit. */
  readonly maxToolCalls?: number;
  /** How much one run may cost before it has to answer. When absent, there is no limit. */
  readonly maxRunCost?: number;
  /**
   * The agent's tools the session may use, in the agent's order. A tool the runtime adds besides the agent's, such as
   * one of motoko-pi's app extensions, is never listed, and the session may use it all the same.
   */
  readonly tools: readonly string[];
  /** The session's own approval rule. When absent, the agent's policy decides. */
  readonly requiresApproval?: ApprovalRule;
  /** The session's budget. When absent, there is no limit. */
  readonly budget?: SessionBudget;
  readonly metadata?: JsonObject;
}

export interface SubmitInput {
  readonly text: string;
  /**
   * What the model reads with the input besides its text, as a text block after it, such as the time, the page the user
   * is on, or what a command the user typed stands for. It is kept with the input, so every later request reads it
   * there. The stream, the queue and the session's title leave it out. A blank one adds nothing. An ask takes none.
   */
  readonly context?: string;
  /**
   * Images the model reads with the text, before it, in order: base64 `data` of a `mimeType` of image/png, image/jpeg,
   * image/gif or image/webp. A model that takes no images reads a placeholder in their place. An ask takes none.
   */
  readonly images?: readonly Image[];
  /** An idempotency key. Submitting the same one again returns the first submission. */
  readonly requestId: string;
  /**
   * What the input does while a run is going. `queue`, the default, waits for the run's answer and starts the next run.
   * `steer` joins the run going on, which reads it after its current tool round; steers join one per round, in the order
   * submitted. `reject` throws `SessionBusyError`.
   * With no run going, each starts a run.
   */
  readonly whenBusy?: "queue" | "steer" | "reject";
  /**
   * Makes the submission an ask. Once the run it starts ends, the runtime's `deliverReply` delivers its answer to this
   * address, and tries again until the delivery succeeds. An ask always queues.
   */
  readonly replyTo?: ReplyAddress;
  /**
   * Stored as it is on the input's entry, for the app's hooks to read back, such as context a hook puts after the
   * input in each request. It is a JSON object, and an ask takes none.
   */
  readonly metadata?: JsonObject;
  /**
   * The app's view model of the input for clients, such as the files it attached, as a JSON object. The `user` event
   * and the queue carry it as it is, and the model never reads it. An ask takes none.
   */
  readonly details?: JsonObject;
  /**
   * Tiers whose calls wait for an operator's decision in the run that takes the input, whatever the session's rule and
   * the agent's policy say: the run it starts, the rounds after it joins a run, and a `continue` of that run. The tiers
   * are of the agent's tools. An ask takes none.
   */
  readonly requiresApproval?: InputApprovalRule;
  /**
   * Changes what the session runs with, as `configure` would, in the commit where a run takes the input: the run it
   * starts, or the run it joins once the run going on ends. The run going on keeps what it runs with, and the change
   * stays the session's after the input's run. Inputs one run takes apply theirs in the order submitted, and an input
   * withdrawn or dropped before a run takes it changes nothing. `submit` refuses a change `configure` refuses, as
   * `configure` does, admitting nothing. A steer, which joins the run going on, and an ask take none.
   */
  readonly configure?: InputChange;
}

export interface SubmitResult {
  readonly submissionId: string;
  /**
   * The session's title once `submit` admitted the input, as `listSessions` lists it then. Absent for an ask, for a
   * `continue`, and for a session that still has none.
   */
  readonly title?: string;
}

export interface ContinueInput {
  /** An idempotency key. Continuing with the same one again returns the first continue. */
  readonly requestId: string;
  /**
   * Tiers whose calls wait for an operator's decision in the run the continue starts, and in a `continue` of that run,
   * as an input's `requiresApproval` does, on top of those the run it carries on gated.
   */
  readonly requiresApproval?: InputApprovalRule;
  /**
   * Changes what the session runs with, as `configure` would, in the commit that starts the continue's run, after the
   * changes of inputs a failed run left waiting. `continue` refuses a change `configure` refuses, as `configure` does.
   */
  readonly configure?: InputChange;
}

/**
 * What `withdraw` did. `withdrawn` means the input was waiting and never reaches the agent, and `input` is it, as `abort`
 * hands one back. `already_placed` means a run took it first. `settled` means it was answered, withdrawn already, or
 * dropped with its run, so a withdraw sent again does not hand the input back again.
 */
export type WithdrawResult =
  | { readonly outcome: "withdrawn"; readonly input: WithdrawnInput }
  | { readonly outcome: "already_placed" | "settled" };

/** What `abort` did. */
export interface AbortResult {
  /**
   * The inputs that waited for a run and now never reach the agent, in the order they were submitted, for a client to
   * hand back to the user. An ask's is not among them, because its asker gets an answer.
   */
  readonly withdrawn: WithdrawnInput[];
}

export interface WaitOptions {
  /** Ends the wait, which rejects with the signal's reason. The input goes on. */
  readonly signal?: AbortSignal;
}

/**
 * How an input settled. `answered` carries the answer of the run that took it: the text of the run's last reply, and
 * the structured answer of an agent with an `output`.
 * `unanswered` says why it has none, as the run's `run:end` says it: its `reason`, and its `code` and `error` when it has
 * them.
 */
export type SubmissionOutcome =
  | {
      readonly status: "answered";
      readonly text: string;
      /**
       * The answer of an agent with an `output`, as JSON the output takes: the arguments of its `answer` call, or the
       * text of a reply that answered with such JSON. `text` is then that JSON's text. Absent for an agent without an
       * output, and for a run that answered with neither.
       */
      readonly data?: JsonValue;
    }
  | {
      readonly status: "unanswered";
      readonly reason: UnansweredReason;
      readonly code?: string;
      readonly error?: string;
    };

export interface CompactOptions {
  /** What the summary should keep, added to the summarization prompt. */
  readonly instructions?: string;
}

export interface EventsOptions {
  /** Resume after this cursor. When omitted, the stream replays from its start. */
  readonly from?: Cursor | string;
  /**
   * Whether the stream follows the session on once it reaches the session's newest commit. With `false`, it ends there,
   * having sent what folds into the session's view as that commit left it. Default: true.
   */
  readonly live?: boolean;
  /** Ends the iteration. */
  readonly signal?: AbortSignal;
}

/**
 * One session of an instance. A child session is the one a delegate's call runs its sub-agent in. It is followed,
 * decided in and aborted like any other, under its sub-agent's tools and policy. Only its delegate submits to it, so
 * `submit`, `continue`, `withdraw`, `configure`, `compact`, `rename` and `delete` reject with `SessionOwnedError`.
 */
export interface MotokoSession {
  readonly id: string;
  /**
   * Admits the input durably and resolves once admitted. The run's progress arrives as events. Rejects with
   * `BudgetExceededError`, admitting nothing, once the session spent its `budget`.
   */
  submit(input: SubmitInput): Promise<SubmitResult>;
  /**
   * Starts a run on the session's context as it is, without a new message. It carries on a run that ended without an
   * answer, such as one that reached its turn limit, from where it stopped. Inputs a failed run left waiting join it.
   * It works only while no run is going, and a busy session rejects with `SessionBusyError`. A context that ends with
   * an answer has nothing to answer, so the run ends at once as `nothing_to_answer`. It resolves once admitted, as
   * `submit` does.
   */
  continue(input: ContinueInput): Promise<SubmitResult>;
  /**
   * Takes back an input still waiting for a run, by the `submissionId` its `submit` gave. Rejects with
   * `InvalidRequestError` for a submission of another session, or for one of an ask, whose asker waits for its answer.
   */
  withdraw(submissionId: string): Promise<WithdrawResult>;
  /**
   * Waits until the input that `submit` or `continue` admitted as `submissionId` settles, and resolves how. It settles
   * when the run that took it ends, or when it is withdrawn or dropped before a run takes it. An input that a failed run
   * left waiting settles with the run that takes it later. The wait reads committed state, so it serves a submission
   * after a restart, and one that settled long ago at once. Rejects with `InvalidRequestError` for a submission of
   * another session.
   */
  wait(submissionId: string, options?: WaitOptions): Promise<SubmissionOutcome>;
  /**
   * The session's events from `from`, or from the session's start by default, then live until the instance closes,
   * `signal` aborts or the iteration ends. With `live: false`, it ends once it reaches the session's newest commit.
   */
  events(options?: EventsOptions): AsyncIterable<StreamItem>;
  /**
   * Decides calls waiting for approval, all in one commit. Every decision is applied, or none is when any call neither
   * waits nor was decided, and then it rejects with `ApprovalNotPendingError`. A call that a decision reached
   * first is `already_decided`, also once it went on, so a decision may be sent again.
   */
  approve(decisions: readonly ApprovalDecision[]): Promise<ApprovalOutcome[]>;
  /**
   * Replies to a deferred call of the session with the token of its reply address. The call returns `text` as its
   * result, or as an error result with `isError`. A second reply to the same call is `already_replied`. Rejects with
   * `ReplyNotPendingError`, changing nothing, for a call that waits for no reply, has ended or passed its deadline, or
   * whose token is another.
   */
  reply(input: ReplyInput): Promise<ReplyResult>;
  /**
   * Stops the run and takes back every input that waits for one, all in one commit. What the run produced so far is
   * kept, and it ends as aborted. Resolves with the inputs taken back. An `abort` of a session with no run and nothing
   * waiting changes nothing, so one sent again lists only what waited since. A call that rejects may have taken the
   * inputs already. Whether the next `abort` then lists them is the runtime's: motoko-durable's does, motoko-pi's does not.
   */
  abort(): Promise<AbortResult>;
  /**
   * Summarizes the session's older messages into what the model reads from then on. The thread keeps them. Resolves
   * once the compaction is admitted. It runs while the session keeps working, and its summary lands at once when the
   * session is idle, else at the run's next boundary. The stream shows `compaction:start`, then `session:compacted`
   * and `compaction:end`, or `compaction:end` with an `error`.
   */
  compact(options?: CompactOptions): Promise<void>;
  /**
   * Changes what the session runs with, in one commit. A model or tool change applies from the run's next model
   * request. An approval change applies to calls that reach the gate after it, and a call already waiting keeps waiting
   * for its decision.
   */
  configure(change: SessionChange): Promise<void>;
  /**
   * The session as `listSessions` lists it now. A child session answers too, though the list leaves it out, titled by
   * the start of its task.
   */
  info(): Promise<SessionInfo>;
  settings(): Promise<SessionSettings>;
  /**
   * What the session spent on model requests, its child sessions' included: every request that returned, a failed or
   * aborted one and a compaction's too, in the commit that records it.
   */
  usage(): Promise<Spent>;
  /**
   * How many tokens the session's next model request holds, as pi-ai's `estimateContextTokens` estimates them from the
   * committed messages the model reads: the usage its newest reply reported for its request, which counts the system
   * prompt and tools, and an estimate of each message after that reply. Before any reply reported usage, and after a
   * compaction's summary, every message is estimated. 0 for a session that holds no message.
   */
  contextTokens(): Promise<number>;
  /**
   * The base64 bytes of image `ref`, as the session's events show it by reference, read from the runtime's image store.
   * `undefined` for a reference the session did not store first, an image the store no longer holds, or a runtime
   * with no image store. Rejects with `ImageStoreError` when the store fails after the runtime's retries.
   */
  image(ref: string): Promise<string | undefined>;
  /**
   * Names the session. `title` is its title from now on, on one line, and `null` puts back its default, the start of
   * its first message. Resolves the session as `listSessions` lists it now. Rejects with `InvalidRequestError` for a
   * title that is blank or longer than 100 characters, and changes nothing.
   */
  rename(title: string | null): Promise<SessionInfo>;
  /**
   * Deletes the session and its child sessions. It stops its run, ends their readers and hides them at once, so their
   * calls reject with `SessionNotFoundError`. When their data is erased is up to the runtime.
   */
  delete(): Promise<void>;
}

/** One instance of an agent: the sessions of one scope, which its runtime serves. */
export interface MotokoInstance {
  readonly scope: StorageScope;
  readonly agent: AgentDefinition;
  /** Idempotent with `requestId`. A retry, also after a restart or from another process, returns the first session. */
  createSession(options?: SessionOptions): Promise<SessionInfo>;
  /** Oldest first. A child session is left out. Its parent names it. */
  listSessions(): Promise<SessionInfo[]>;
  /** What the instance's sessions spent on model requests, their child sessions' included, as `usage` counts it. */
  usage(): Promise<Spent>;
  session(id: string): MotokoSession;
  /**
   * The instance's sessions as a snapshot that an instance of this agent in any runtime imports: each session's
   * settings, its history as the model read it and its stream showed it, the submissions it admitted and how they
   * settled, and what it spent. Its images go in by their bytes, and one the image store no longer holds as missing.
   * Rejects with `SessionUnsettledError`, and exports nothing, while a session has work left: a run going on, an input
   * waiting, an ask's answer not delivered, or a compaction under way. It reads each session once, so the app stops
   * writing to the instance before it exports, and keeps it stopped until the instance it imports serves in its place.
   */
  export(): Promise<InstanceSnapshot>;
  /**
   * Makes the sessions of `snapshot`, as `export` gave them, in this instance, which must hold no session, and
   * resolves the id each session has now. The snapshot is of an instance of this agent, in any runtime and under any
   * name. Nothing runs as it imports: no model request, no tool and no delivery. Each session gets a new id, never one
   * a deleted session had, and keeps its settings as it stored them.
   *
   * The sessions land together or not at all. An import whose sessions landed already, run again or racing the one
   * that landed them, makes nothing and resolves the ids the instance holds, so an import that rejected without saying
   * whether it landed, as when the store's answer was lost, is run again with the same snapshot. Of imports of two
   * snapshots that race, one lands and the other is refused.
   *
   * The app keeps the instance from being written while it imports, as it does the one it exports: a session created
   * while the import writes may land beside the import's sessions.
   *
   * Rejects with `InvalidRequestError`, having written no session, for a value that is not a snapshot, for a history
   * with a run that has not ended, for a snapshot of another kind of agent, for a session of an agent that is not the
   * instance's, for an instance that holds a session the snapshot did not make, another snapshot's included, and for
   * one that holds only some of the snapshot's sessions. It trusts what the snapshot says, settings and history alike,
   * so a snapshot from elsewhere needs the app's own checks.
   */
  import(snapshot: InstanceSnapshot): Promise<ImportResult>;
}

/** What serves the instances of a set of agents. Each runtime package makes one. */
export interface MotokoRuntime {
  /** The instance `name` of `agent`. */
  get(agent: AgentDefinition | string, name: string): MotokoInstance;
  /** Lets go of what the runtime holds. Calls on its instances reject afterwards. */
  close(): Promise<void>;
}
