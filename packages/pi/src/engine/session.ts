import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { configure, ConversationBusy, LiveDoc } from "@earendil-works/pi-durable";
import type {
  AgentChange,
  Conversation,
  ConversationId,
  Cursor,
  Harness,
  SubmissionId,
  Tx,
} from "@earendil-works/pi-durable";

import {
  endsAnswered,
  InvalidRequestError,
  isGated,
  ownsImage,
  refusedAsk,
  refusedConfigure,
  refusedDetails,
  refusedImages,
  refusedInputRule,
  inputRule,
  refusedTitle,
  replyAnswer,
  submittedImages,
  SessionBusyError,
  SessionNotFoundError,
  storedBudget,
  storedInputChange,
  storedTools,
  storeImages,
  untilAborted,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  ApprovalDecision,
  ApprovalOutcome,
  CompactOptions,
  ContinueInput,
  EventsOptions,
  ModelRef,
  MotokoSession,
  ReplyInput,
  ReplyResult,
  RuntimeImages,
  SessionChange,
  SessionInfo,
  SessionSettings,
  Spent,
  StorageScope,
  StoredImage,
  StoredInputChange,
  StoredToolSelection,
  SubmissionOutcome,
  SubmitInput,
  SubmitResult,
  WaitOptions,
  WithdrawResult,
} from "@chia1104/motoko-core";
import { titleOf } from "@chia1104/motoko-wire";
import type { RunStatus, StreamItem } from "@chia1104/motoko-wire";

import { idFromString } from "../ids.ts";

import { decide, ruleOf } from "./approvals.ts";
import { ask } from "./asks.ts";
import { applyChangeOf, keepChange, placedChanges } from "./changes.ts";
import { ImportedDoc } from "./history.ts";
import { contextSession, inputEntry, ownContent, resolveInput } from "./inputs.ts";
import type { ResolvedInput, UnresolvedInput } from "./inputs.ts";
import type { Opened } from "./opened.ts";
import { outcomeOf } from "./outcomes.ts";
import { applyReply } from "./replies.ts";
import { infoOf, isJsonObject, SessionsDoc, TitlesDoc, touch } from "./sessions.ts";
import type { SessionRecord } from "./sessions.ts";
import { AnsweredEntry, ContinueEntry } from "./transcriber.ts";
import { familySpent, refuseOverBudget } from "./usage.ts";

const context = BACKGROUND_CONTEXT;

/** One session of an open instance, for the length of a call on it. */
export interface Serving {
  readonly opened: Opened;
  readonly conversation: Conversation;
  /** The agent the session runs: the instance's own, or a delegate's sub-agent. */
  readonly agent: AgentDefinition;
  /** Runs `work` with the session's events followed, so what it commits reaches the session's readers. */
  watched<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Runs a call that can start work: with the session's events followed and an alarm host armed for it. `"refresh"`
   * resolves `modelsFor` again first.
   */
  starting<T>(models: "refresh" | "keep", work: () => Promise<T>): Promise<T>;
}

/** What a session's calls take from the instance that serves them. */
export interface SessionHome {
  readonly scope: StorageScope;
  /** The runtime's image store, which keeps a message's images before it is admitted. */
  readonly images: RuntimeImages | undefined;
  /** The instance's own agent, whose tools and model a session it lists takes. */
  readonly agent: AgentDefinition;
  /** Whether the runtime has a `deliverReply`, so that a session takes asks. */
  readonly takesAsks: boolean;
  /** The model a session gets when neither it nor its agent names one. */
  readonly defaultModel: ModelRef | undefined;
  modelOf(requested: ModelRef | undefined): ModelRef;
  /** Runs a call on the instance, which it opens first if it has to. */
  run<R>(call: (opened: Opened) => Promise<R>): Promise<R>;
  /**
   * One of the instance's sessions, within `run`. Throws `SessionNotFoundError` for a session the instance does not
   * list and, with `own`, `SessionOwnedError` for one a delegate's call owns.
   */
  serving(opened: Opened, sessionId: string, own: boolean): Promise<Serving>;
  events(sessionId: string, options: EventsOptions | undefined): AsyncGenerator<StreamItem, void, undefined>;
  /** Settles as `work` does, or rejects with `InstanceClosedError` once the instance ends. */
  untilEnded<T>(work: Promise<T>): Promise<T>;
  /** Whether a `deleteSession` is deleting the session: its abort settles the session's inputs. */
  isDeleting(sessionId: string): boolean;
  /** The session's status as a list shows it, after `readSessions`. */
  statusOf(opened: Opened, sessionId: string): Promise<RunStatus>;
  deleteSession(sessionId: string): Promise<void>;
}

/**
 * The input's `configure` as the session keeps it until a run takes it, or `undefined` for none, and for a retry of a
 * request admitted already, which returns the first submission whatever its `configure` says now, as after a deploy.
 * Throws for a change `configure` refuses.
 */
async function checkedChange(
  home: SessionHome,
  agent: AgentDefinition,
  harness: Opened["harness"],
  conversationId: ConversationId,
  input: SubmitInput | ContinueInput,
): Promise<StoredInputChange | undefined> {
  if (input.configure === undefined) return undefined;
  try {
    return storedInputChange(agent, input.configure, home.defaultModel);
  } catch (error) {
    const known = await harness.commit((tx) => tx.submissionByRequest(conversationId, input.requestId), context);
    if (known === undefined) throw error;
    return undefined;
  }
}

/** A call that a session a delegate's call owns refuses. */
const OWN = true;
/** A call that such a session takes too: the operator decides, replies and aborts in it like in any other. */
const ANY = false;

/**
 * The input with the context the session's app extensions resolve for it. A request admitted already resolves none,
 * since its admission returns the first submission as it is.
 */
async function resolvedInput(
  opened: Opened,
  conversationId: ConversationId,
  agent: AgentDefinition,
  requestId: string,
  input: UnresolvedInput,
): Promise<ResolvedInput> {
  const contexts = opened.app.current.contextsOf(agent.kind);
  const plain = {
    content: ownContent(input.text, input.images),
    entry: inputEntry(input.steer, {
      metadata: input.metadata,
      details: input.details,
      requiresApproval: input.requiresApproval,
    }),
  };
  if (contexts.length === 0) return plain;
  const known = await opened.harness.commit((tx) => tx.submissionByRequest(conversationId, requestId), context);
  return known === undefined ? resolveInput(contexts, input) : plain;
}

const TAIL_PAGE = 64;

/**
 * The context's messages from its last reply on, read from its newest entries back. Only tool results follow a round
 * of the agent's `answer`, so it stops at the first message that is not one, a reply or any other.
 */
async function contextTail(tx: Tx, conversationId: ConversationId): Promise<Message[]> {
  const messages: Message[] = [];
  let cursor: Cursor | undefined;
  do {
    const { items, next } = await tx.scanEntries({ conversationId, order: "descending" }, TAIL_PAGE, cursor);
    for (const entry of items) {
      for (const message of (entry.model ?? []).toReversed()) {
        messages.unshift(message);
        if (message.role !== "toolResult") return messages;
      }
    }
    cursor = next;
  } while (cursor !== undefined);
  return messages;
}

/** The answer a context ending in a round of the agent's `answer` gives, as a reply of its model, or `undefined`. */
async function answeredReply(
  tx: Tx,
  conversationId: ConversationId,
  agent: AgentDefinition,
): Promise<AssistantMessage | undefined> {
  if (agent.answer === undefined) return undefined;
  const tail = await contextTail(tx, conversationId);
  const [reply] = tail;
  if (reply?.role !== "assistant" || !endsAnswered(agent, tail)) return undefined;
  const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  return {
    role: "assistant",
    content: [{ type: "text", text: replyAnswer(agent, reply).text }],
    api: reply.api,
    provider: reply.provider,
    model: reply.model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: none },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

/**
 * A submission's images as its session keeps them: put in the image store first, under the conversation's keys, when
 * the runtime has one, so no admitted input refers to an image the store does not hold. A retry of a request admitted
 * already puts none, since its admission returns the first submission, which keeps its own.
 */
async function keptImages(
  home: { readonly scope: StorageScope; readonly images: RuntimeImages | undefined },
  harness: Harness,
  conversationId: ConversationId,
  input: SubmitInput,
): Promise<readonly StoredImage[]> {
  const images = submittedImages(input);
  if (home.images === undefined || images.length === 0) return images;
  const known = await harness.commit((tx) => tx.submissionByRequest(conversationId, input.requestId), context);
  if (known !== undefined) return [];
  return storeImages(home.images, home.scope, String(conversationId), images);
}

/** The submissions an import carried to the session. */
async function carriedOf(harness: Harness, conversationId: ConversationId) {
  return (await harness.snapshot(ImportedDoc, conversationId, context))?.submissions ?? [];
}

/**
 * Keeps on `record` the tiers the run continue `submissionId` starts gates besides its inputs': its own `rule`, and
 * those of the run it carries on that its inputs do not hold. That run is the failed one whose inputs `failed` names,
 * or, with none, an imported history's last.
 */
function keepContinued(
  record: SessionRecord,
  submissionId: number,
  failed: readonly number[] | undefined,
  rule: { readonly add: readonly string[] } | undefined,
): void {
  const prior = record.continued;
  const carriesOn =
    prior !== undefined &&
    (failed === undefined
      ? prior.submissionId === undefined
      : prior.submissionId !== undefined && failed.includes(prior.submissionId));
  const tiers = new Set([...(carriesOn ? prior.add : []), ...(rule?.add ?? [])]);
  if (tiers.size === 0) {
    delete record.continued;
    return;
  }
  record.continued = { submissionId, add: [...tiers] };
  record.inputRules = true;
}

/** What a `submit` or `continue` an import carried returned, for a retry of it. */
async function carriedResult(
  harness: Harness,
  conversationId: ConversationId,
  requestId: string,
): Promise<SubmitResult | undefined> {
  const carried = (await carriedOf(harness, conversationId)).find((submission) => submission.requestId === requestId);
  if (carried === undefined) return undefined;
  const { submissionId, title } = carried;
  return { submissionId, ...(title !== undefined && { title }) };
}

/** A submission an import carried, by its id, or `undefined` for one it did not carry. */
async function carriedSubmission(harness: Harness, conversationId: ConversationId, submissionId: string) {
  return (await carriedOf(harness, conversationId)).find((submission) => submission.submissionId === submissionId);
}

function refusedMetadata({ metadata }: SubmitInput): string | undefined {
  if (metadata === undefined) return undefined;
  return isJsonObject(metadata) ? undefined : "`metadata` is not a JSON object";
}

export class Session implements MotokoSession {
  readonly #home: SessionHome;
  readonly id: string;

  constructor(home: SessionHome, id: string) {
    this.#home = home;
    this.id = id;
  }

  #serve<R>(own: boolean, call: (serving: Serving) => Promise<R>): Promise<R> {
    return this.#home.run(async (opened) => call(await this.#home.serving(opened, this.id, own)));
  }

  submit(input: SubmitInput): Promise<SubmitResult> {
    const { replyTo } = input;
    const refused =
      replyTo === undefined
        ? (refusedMetadata(input) ?? refusedDetails(input) ?? refusedImages(input) ?? refusedConfigure(input))
        : refusedAsk(input, this.#home.takesAsks);
    if (refused !== undefined) return Promise.reject(new InvalidRequestError(refused));
    const sessionId = this.id;
    const home = this.#home;
    return this.#serve(OWN, ({ opened, conversation, agent, starting }) =>
      starting("refresh", async () => {
        const { harness } = opened;
        const { text, requestId } = input;
        const refusedRule = refusedInputRule(agent.kind, opened.app.current.catalog.tiers(agent.kind), input);
        if (refusedRule !== undefined) throw new InvalidRequestError(refusedRule);
        const carried = await carriedResult(harness, conversation.id, requestId);
        if (carried !== undefined) return carried;
        const change = await checkedChange(home, agent, harness, conversation.id, input);
        const steer = input.whenBusy === "steer";
        const rule = inputRule(input);
        await refuseOverBudget(harness, opened.sessions, conversation.id, requestId);
        const resolved = await resolvedInput(opened, conversation.id, agent, requestId, {
          session: contextSession(sessionId, opened.sessions?.sessions[sessionId]?.metadata),
          text,
          images: await keptImages(this.#home, harness, conversation.id, input),
          ...(input.metadata !== undefined && { metadata: input.metadata }),
          ...(input.details !== undefined && { details: input.details }),
          ...(rule !== undefined && { requiresApproval: rule }),
          steer,
        });
        if (replyTo !== undefined) {
          const placed = (tx: Tx) =>
            placedChanges(
              tx,
              conversation.id,
              applyChangeOf(agent, () => opened.tools),
            );
          const asked = { text, requestId, replyTo };
          const submissionId = await ask(harness, conversation, opened.courier, asked, resolved, placed);
          return { submissionId: String(submissionId) };
        }
        try {
          const id = await harness.commit(async (tx) => {
            // pi-durable throws `ReadAfterWrite` for a table read after the admission's writes.
            const known = await tx.submissionByRequest(conversation.id, requestId);
            const applyPlaced = await placedChanges(
              tx,
              conversation.id,
              applyChangeOf(agent, () => opened.tools),
            );
            // pi's `followUp`, its default, is what `queue` asks for. A steer to an idle session starts a run.
            const admitted = await conversation.admit(tx, {
              type: "input",
              content: resolved.content,
              requestId,
              ...(steer && { whenBusy: "steer" as const }),
              ...(input.whenBusy === "reject" && { whenBusy: "reject" as const }),
              ...(resolved.entry !== undefined && { entry: resolved.entry }),
            });
            if (known === undefined && change !== undefined) {
              await keepChange(tx, conversation.id, admitted, change);
            }
            await applyPlaced();
            const { titles } = await tx.doc(TitlesDoc, conversation.id);
            if (known === undefined) {
              const record = (await tx.doc(SessionsDoc)).sessions[sessionId];
              touch(record, text);
              if (rule !== undefined && record !== undefined) record.inputRules = true;
              const title = record?.title ?? record?.firstMessage;
              if (title !== undefined) titles[String(admitted)] = title;
            }
            return { admitted, title: titles[String(admitted)] };
          }, context);
          return { submissionId: String(id.admitted), ...(id.title !== undefined && { title: id.title }) };
        } catch (error) {
          throw error instanceof ConversationBusy ? new SessionBusyError(sessionId) : error;
        }
      }),
    );
  }

  continue(input: ContinueInput): Promise<SubmitResult> {
    const sessionId = this.id;
    const home = this.#home;
    return this.#serve(OWN, ({ opened, conversation, agent, starting }) =>
      starting("refresh", async () => {
        const refusedRule = refusedInputRule(agent.kind, opened.app.current.catalog.tiers(agent.kind), input);
        if (refusedRule !== undefined) throw new InvalidRequestError(refusedRule);
        const carried = await carriedResult(opened.harness, conversation.id, input.requestId);
        if (carried !== undefined) return { submissionId: carried.submissionId };
        const change = await checkedChange(home, agent, opened.harness, conversation.id, input);
        await refuseOverBudget(opened.harness, opened.sessions, conversation.id, input.requestId);
        const rule = inputRule(input);
        try {
          const { requestId } = input;
          const id = await opened.harness.commit(async (tx) => {
            // pi-durable throws `ReadAfterWrite` for a table read after the admission's writes.
            const known = await tx.submissionByRequest(conversation.id, requestId);
            const answered = known === undefined ? await answeredReply(tx, conversation.id, agent) : undefined;
            // The admission ends pi-durable's record of the failed run, whose inputs name the run the continue carries on.
            const failed = (await tx.doc(LiveDoc, conversation.id)).runFailure?.inputs.map(Number);
            const applyPlaced = await placedChanges(
              tx,
              conversation.id,
              applyChangeOf(agent, () => opened.tools),
            );
            const admitted = await conversation.admit(tx, { type: "continue", requestId });
            if (known === undefined && change !== undefined) {
              await keepChange(tx, conversation.id, admitted, change);
            }
            await applyPlaced();
            const alone = (await tx.doc(LiveDoc, conversation.id)).run?.inputs.length === 1;
            if (known === undefined && alone) {
              await tx.appendEntry(ContinueEntry, conversation.id, {
                data: { submissionId: admitted, ...(rule !== undefined && { requiresApproval: rule }) },
              });
              if (answered !== undefined) await tx.appendEntry(AnsweredEntry, conversation.id, { model: [answered] });
            }
            if (known === undefined) {
              const record = (await tx.doc(SessionsDoc)).sessions[sessionId];
              touch(record);
              if (record !== undefined) keepContinued(record, Number(admitted), failed, rule);
            }
            return admitted;
          }, context);
          return { submissionId: String(id) };
        } catch (error) {
          throw error instanceof ConversationBusy ? new SessionBusyError(sessionId) : error;
        }
      }),
    );
  }

  events(options?: EventsOptions): AsyncIterable<StreamItem> {
    return { [Symbol.asyncIterator]: () => this.#home.events(this.id, options) };
  }

  approve(decisions: readonly ApprovalDecision[]): Promise<ApprovalOutcome[]> {
    return this.#serve(ANY, ({ opened, conversation, agent, starting }) =>
      starting("refresh", () => {
        const rule = ruleOf(opened.sessions, conversation.id);
        const gated = (name: string) => isGated(agent, opened.app.current.catalog.tool(agent.kind, name), rule);
        return decide(opened.harness, conversation.id, gated, decisions);
      }),
    );
  }

  reply(input: ReplyInput): Promise<ReplyResult> {
    return this.#serve(ANY, ({ opened, conversation, starting }) =>
      starting("keep", () => applyReply(opened.harness, conversation.id, input)),
    );
  }

  abort(): Promise<void> {
    return this.#serve(ANY, ({ conversation, starting }) => starting("keep", () => conversation.abort(context)));
  }

  compact(options?: CompactOptions): Promise<void> {
    return this.#serve(OWN, ({ conversation, starting }) =>
      starting("refresh", async () => {
        await conversation.compact(options?.instructions, context);
      }),
    );
  }

  withdraw(submissionId: string): Promise<WithdrawResult> {
    const sessionId = this.id;
    return this.#serve(OWN, async ({ opened, conversation, watched }) => {
      const { harness } = opened;
      const carried = await carriedSubmission(harness, conversation.id, submissionId);
      if (carried?.ask === true) {
        throw new InvalidRequestError(`Input ${submissionId} is an ask: its asker waits for its answer`);
      }
      if (carried !== undefined) return { outcome: "settled" };
      const id = idFromString<SubmissionId>(submissionId);
      const record = id === undefined ? undefined : await (await harness.submission(id, context))?.status(context);
      if (id === undefined || record?.type !== "input" || record.conversationId !== conversation.id) {
        throw new InvalidRequestError(`Session ${sessionId} has no input ${submissionId}`);
      }
      if (record.notify !== undefined) {
        throw new InvalidRequestError(`Input ${submissionId} is an ask: its asker waits for its answer`);
      }
      const outcome = await watched(() => harness.abortSubmission(id, context, conversation.id));
      switch (outcome) {
        case "aborted":
          return { outcome: "withdrawn" };
        case "not_found":
          throw new InvalidRequestError(`Session ${sessionId} has no input ${submissionId}`);
        default:
          return { outcome };
      }
    });
  }

  /** pi-durable keeps every submission's lifecycle, and `Submission.wait()` resolves once it settles. */
  wait(submissionId: string, options?: WaitOptions): Promise<SubmissionOutcome> {
    const signal = options?.signal;
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    const home = this.#home;
    const sessionId = this.id;
    const waiting = this.#serve(ANY, async ({ opened, conversation, agent }) => {
      const carried = (await carriedSubmission(opened.harness, conversation.id, submissionId))?.outcome;
      if (carried !== undefined) return carried;
      const id = idFromString<SubmissionId>(submissionId);
      const submission = id === undefined ? undefined : await opened.harness.submission(id, context);
      const record = await submission?.status(context);
      if (submission === undefined || record?.type === "write" || record?.conversationId !== conversation.id) {
        throw new InvalidRequestError(`Session ${sessionId} has no input ${submissionId}`);
      }
      const settled = await submission.wait(signal === undefined ? context : withAbortSignal(signal, context));
      if (home.isDeleting(sessionId)) throw new SessionNotFoundError(sessionId);
      const outcome = await outcomeOf(opened.harness, conversation, agent, settled);
      await opened.conversation(sessionId);
      return outcome;
    });
    return untilAborted(home.untilEnded(waiting), signal);
  }

  configure(change: SessionChange): Promise<void> {
    const home = this.#home;
    const sessionId = this.id;
    let model: ModelRef | undefined;
    let tools: StoredToolSelection | null | undefined;
    let budget: SessionRecord["budget"] | null | undefined;
    const { metadata } = change;
    try {
      if (change.model !== undefined) model = home.modelOf(change.model ?? undefined);
      if (change.tools !== undefined) tools = change.tools === null ? null : storedTools(home.agent, change.tools);
      if (change.budget !== undefined) budget = change.budget === null ? null : storedBudget(change.budget);
      if (metadata !== undefined && metadata !== null && !isJsonObject(metadata)) {
        throw new TypeError("`metadata` is not a JSON object");
      }
    } catch (error) {
      return Promise.reject(error);
    }
    return home.run(async (opened) => {
      const requiresApproval = change.requiresApproval;
      const rule =
        requiresApproval === undefined || requiresApproval === null
          ? requiresApproval
          : opened.storedRule(home.agent, requiresApproval);
      const { conversation } = await home.serving(opened, sessionId, OWN);
      const agentChange: AgentChange = {
        ...(model !== undefined && { model }),
        ...(change.thinkingLevel !== undefined && { thinkingLevel: change.thinkingLevel }),
        ...(change.maxTurns !== undefined && { maxTurns: change.maxTurns }),
        ...(tools !== undefined && opened.toolsChange(home.agent, tools)),
      };
      const agentChanges = Object.keys(agentChange).length > 0;
      if (!agentChanges && rule === undefined && metadata === undefined && budget === undefined) return;
      // One commit, so pi-durable's `RangeError` for a bad `maxTurns` discards the whole change.
      await opened.harness.commit(async (tx) => {
        if (agentChanges) await configure(tx, conversation.id, agentChange);
        if (rule === undefined && tools === undefined && metadata === undefined && budget === undefined) return;
        const doc = await tx.doc(SessionsDoc);
        const record = doc.sessions[sessionId];
        if (record === undefined) throw new SessionNotFoundError(sessionId);
        if (rule === null) delete record.requiresApproval;
        else if (rule !== undefined) record.requiresApproval = rule;
        if (tools === null) delete record.tools;
        else if (tools !== undefined) record.tools = tools;
        if (record.tools !== undefined) doc.agentTools = opened.toolNames();
        if (metadata === null) delete record.metadata;
        else if (metadata !== undefined) record.metadata = metadata;
        if (budget === null) delete record.budget;
        else if (budget !== undefined) record.budget = budget;
      }, context);
      await opened.readSessions();
    });
  }

  settings(): Promise<SessionSettings> {
    const sessionId = this.id;
    return this.#serve(ANY, async ({ opened, conversation, agent: definition }) => {
      const agent = await conversation.agent(context);
      if (agent.model === undefined) throw new Error(`Session ${sessionId} has no model`);
      // pi-durable resolves the tools a session enables into those offered to the model, those other tools may call
      // and the lazy ones `tool_search` has yet to load. Motoko never narrows `modelTools`, so each is in one of them.
      const enabled = new Set([...agent.tools, ...agent.callable, ...agent.deferred].map((tool) => tool.name));
      const rule = ruleOf(opened.sessions, conversation.id);
      const { metadata, budget } = opened.sessions?.sessions[sessionId] ?? {};
      return {
        model: { provider: agent.model.provider, modelId: agent.model.modelId },
        thinkingLevel: agent.thinkingLevel,
        ...(agent.maxTurns !== undefined && { maxTurns: agent.maxTurns }),
        tools: definition.tools.map((tool) => tool.name).filter((name) => enabled.has(name)),
        ...(rule !== undefined && { requiresApproval: rule }),
        ...(budget !== undefined && { budget: { ...budget } }),
        ...(metadata !== undefined && { metadata }),
      };
    });
  }

  usage(): Promise<Spent> {
    const sessionId = this.id;
    return this.#serve(ANY, ({ opened }) => familySpent(opened.harness, opened.sessions, sessionId));
  }

  contextTokens(): Promise<number> {
    return this.#serve(ANY, async ({ conversation }) => {
      const { messages } = await conversation.context(context);
      return estimateContextTokens(messages).tokens;
    });
  }

  image(ref: string): Promise<string | undefined> {
    const sessionId = this.id;
    const { images, scope } = this.#home;
    return this.#serve(ANY, async () => {
      if (images === undefined || !(await ownsImage(sessionId, ref))) return undefined;
      return images.reader.read(scope, ref);
    });
  }

  rename(title: string | null): Promise<SessionInfo> {
    const refused = title === null ? undefined : refusedTitle(title);
    if (refused !== undefined) return Promise.reject(new InvalidRequestError(refused));
    const sessionId = this.id;
    const home = this.#home;
    return this.#serve(OWN, async ({ opened }) => {
      await opened.harness.commit(async (tx) => {
        const record = (await tx.doc(SessionsDoc)).sessions[sessionId];
        if (record === undefined) throw new SessionNotFoundError(sessionId);
        const named = title === null ? undefined : titleOf(title);
        if (named === undefined) delete record.title;
        else record.title = named;
      }, context);
      const record = (await opened.readSessions())?.sessions[sessionId];
      if (record === undefined) throw new SessionNotFoundError(sessionId);
      return infoOf(sessionId, record, await home.statusOf(opened, sessionId));
    });
  }

  delete(): Promise<void> {
    return this.#home.deleteSession(this.id);
  }
}
