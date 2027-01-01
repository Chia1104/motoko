import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";

import {
  assertOneOf,
  assertRunnable,
  assertScope,
  BudgetExceededError,
  InvalidRequestError,
  listedStatus,
  nothingSpent,
  overBudget,
  ownsImage,
  refusedAsk,
  refusedConfigure,
  refusedContext,
  refusedDetails,
  refusedImages,
  refusedInputRule,
  refusedMetadata,
  refusedTitle,
  SessionNotFoundError,
  SessionOwnedError,
  storedInputChange,
  storeImages,
  submittedImages,
  sumSpent,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  ContinueInput,
  MotokoInstance,
  MotokoRuntime,
  MotokoSession,
  RunStatus,
  SessionInfo,
  SessionOptions,
  SessionSettings,
  StorageScope,
  SubmitInput,
  SubmitResult,
} from "@chia1104/motoko-core";

import { memoryDriver } from "./driver.ts";
import type { AdvanceResult, SessionRef } from "./driver.ts";
import {
  aborted,
  approved,
  compactionStarted,
  configured,
  continued,
  created,
  handedBack,
  renamed,
  replied,
  submitted,
  withdrawn,
} from "./engine/calls.ts";
import { familySpent, infoOf, ownSubmission, statusOf } from "./engine/doc.ts";
import { Engine } from "./engine/engine.ts";
import { providerSessions } from "./engine/provider-sessions.ts";
import { events, wait } from "./engine/readers.ts";
import { advance } from "./engine/step.ts";
import { messagesOf } from "./log.ts";
import type { DurableRuntimeOptions } from "./options.ts";
import { exportInstance, importInstance } from "./snapshot.ts";
import type { SessionDoc } from "./store.ts";

/** The session API on a `SessionStore`, and the step a driver takes. */
export interface DurableRuntime extends MotokoRuntime {
  /**
   * Takes the session's next step and commits it: it takes an input, asks the model once, ends one tool call, makes or
   * submits to a delegate's child session, delivers an ask's answer, parks the run at a gated call or a delegate's call,
   * or ends the run. Calling it again, at once or after a throw, is safe: it reads what is
   * committed and does what comes next, and a step another call committed first is not committed twice.
   */
  advance(ref: SessionRef): Promise<AdvanceResult>;
}

/**
 * Whether the session admitted `requestId` already. Throws `SessionNotFoundError` for a session that is gone, before
 * any image is put, and `BudgetExceededError` for any other input to a session that spent its budget, so a retry of a
 * request admitted already returns the first submission.
 */
async function admittedBefore(engine: Engine, ref: SessionRef, requestId: string): Promise<boolean> {
  const stored = await engine.store.read(ref.scope, ref.sessionId);
  if (stored === undefined) throw new SessionNotFoundError(ref.sessionId);
  if (ownSubmission(stored.doc.submissions, requestId) !== undefined) return true;
  const { budget } = stored.doc;
  if (budget === undefined) return false;
  const spent = overBudget(budget, familySpent(await engine.store.list(ref.scope), ref.sessionId));
  if (spent !== undefined) throw new BudgetExceededError(ref.sessionId, spent);
  return false;
}

/** The input's `configure` as the session keeps it. Throws for a change `configure` refuses. */
const changeOf = (engine: Engine, agent: AgentDefinition, input: SubmitInput | ContinueInput) =>
  input.configure === undefined ? undefined : storedInputChange(agent, input.configure, engine.options.defaultModel);

async function submit(
  engine: Engine,
  ref: SessionRef,
  agent: AgentDefinition,
  input: SubmitInput,
): Promise<SubmitResult> {
  const refused =
    input.replyTo === undefined
      ? (refusedMetadata(input) ??
        refusedDetails(input) ??
        refusedContext(input) ??
        refusedImages(input) ??
        refusedInputRule(agent.kind, agent.tiers, input) ??
        refusedConfigure(input))
      : refusedAsk(input, engine.options.deliverReply !== undefined);
  if (refused !== undefined) throw new InvalidRequestError(refused);
  const admitted = await admittedBefore(engine, ref, input.requestId);
  // A retry of a request admitted already returns the first submission, whatever its `configure` says now.
  const change = admitted ? undefined : changeOf(engine, agent, input);
  const images = submittedImages(input);
  // The images go to the store first, so no commit refers to an image the store does not hold. A retry puts none.
  const kept =
    admitted || engine.images === undefined
      ? images
      : await storeImages(engine.images, ref.scope, ref.sessionId, images);
  return engine.mutate(ref, submitted(input, false, kept, change));
}

/**
 * Deletes the session and, first, the child sessions its delegates' calls made, and frees what pi-ai keeps here for
 * each of them. Their images stay in the image store, for the app to keep or delete.
 */
async function remove(engine: Engine, ref: SessionRef): Promise<void> {
  const sessions = await engine.store.list(ref.scope);
  const removeWithChildren = async (sessionId: string) => {
    for (const { id, doc } of sessions) if (doc.parent?.sessionId === sessionId) await removeWithChildren(id);
    await engine.store.delete(ref.scope, sessionId);
    engine.publish({ scope: ref.scope, sessionId }, { type: "changed" });
    const provider = sessions.find(({ id }) => id === sessionId)?.doc.providerSessionId;
    providerSessions.deleted(engine, { scope: ref.scope, sessionId }, provider);
  };
  await removeWithChildren(ref.sessionId);
}

/**
 * The scope's sessions as `listSessions` lists them, each with its status, or only the one of `sessionId`, which may be
 * a child session. Only a session whose document says a run goes on has its run's log read, and for one session only
 * it and its child sessions. A call of a child session that waits for a decision shows on the session that owns it.
 */
async function listed(engine: Engine, scope: StorageScope, sessionId?: string): Promise<SessionInfo[]> {
  const sessions = await engine.store.list(scope);
  const parents = new Map(
    sessions.flatMap(({ id, doc }) => (doc.parent === undefined ? [] : [[id, doc.parent.sessionId]])),
  );
  const parentOf = (id: string) => parents.get(id);
  const inFamily = (id: string) => {
    for (let at: string | undefined = id; at !== undefined; at = parentOf(at)) if (at === sessionId) return true;
    return false;
  };
  const statuses = new Map<string, RunStatus>();
  await Promise.all(
    sessions.map(async ({ id, doc }) => {
      if (doc.run === undefined || (sessionId !== undefined && !inFamily(id))) return;
      const status = statusOf(await engine.entries({ scope, sessionId: id }, doc, doc.run));
      if (status !== "idle") statuses.set(id, status);
    }),
  );
  return sessions
    .filter(({ id, doc }) => (sessionId === undefined ? doc.parent === undefined : id === sessionId))
    .map((stored) => infoOf(stored, listedStatus(stored.id, statuses, parentOf)));
}

/** The session as `listSessions` lists it now. */
async function listedOne(engine: Engine, scope: StorageScope, sessionId: string): Promise<SessionInfo> {
  const [info] = await listed(engine, scope, sessionId);
  if (info === undefined) throw new SessionNotFoundError(sessionId);
  return info;
}

function sessionOf(engine: Engine, ref: SessionRef, agent: AgentDefinition): MotokoSession {
  const read = async () => {
    engine.checkOpen(ref.scope);
    const stored = await engine.store.read(ref.scope, ref.sessionId);
    if (stored === undefined) throw new SessionNotFoundError(ref.sessionId);
    return stored;
  };
  return {
    id: ref.sessionId,
    submit: (input) => submit(engine, ref, agent, input),
    continue: async (input) => {
      const refused = refusedInputRule(agent.kind, agent.tiers, input);
      if (refused !== undefined) throw new InvalidRequestError(refused);
      const admitted = await admittedBefore(engine, ref, input.requestId);
      return engine.mutate(ref, continued(input, admitted ? undefined : changeOf(engine, agent, input)));
    },
    withdraw: (submissionId) => engine.mutate(ref, withdrawn(submissionId)),
    wait: (submissionId, options) => wait(engine, ref, submissionId, options?.signal),
    events: (options) => events(engine, ref, options),
    approve: (decisions) => engine.mutate(ref, approved(decisions)),
    reply: (input) => engine.mutate(ref, replied(input)),
    abort: async () => {
      await engine.mutate(ref, aborted);
      return engine.mutate(ref, handedBack);
    },
    compact: (options = {}) => engine.mutate(ref, compactionStarted(options)),
    configure: async (change) => engine.mutate(ref, configured(agent, change, engine.options.defaultModel)),
    info: async () => {
      engine.checkOpen(ref.scope);
      return listedOne(engine, ref.scope, ref.sessionId);
    },
    settings: async (): Promise<SessionSettings> => {
      const { doc } = await read();
      return {
        model: doc.model,
        thinkingLevel: engine.thinkingLevel(doc),
        ...(doc.maxTurns !== undefined && { maxTurns: doc.maxTurns }),
        ...(doc.maxToolCalls !== undefined && { maxToolCalls: doc.maxToolCalls }),
        ...(doc.maxRunCost !== undefined && { maxRunCost: doc.maxRunCost }),
        tools: engine.toolsOf(engine.agentOf(ref.scope, doc), doc).map((tool) => tool.name),
        ...(doc.requiresApproval !== undefined && { requiresApproval: doc.requiresApproval }),
        ...(doc.budget !== undefined && { budget: doc.budget }),
        ...(doc.metadata !== undefined && { metadata: doc.metadata }),
      };
    },
    usage: async () => {
      engine.checkOpen(ref.scope);
      const sessions = await engine.store.list(ref.scope);
      if (!sessions.some(({ id }) => id === ref.sessionId)) throw new SessionNotFoundError(ref.sessionId);
      return familySpent(sessions, ref.sessionId);
    },
    contextTokens: async () => {
      const { doc } = await read();
      // What the model reads, as a model step reads it, from the entry the newest compaction kept.
      return estimateContextTokens(messagesOf(await engine.entries(ref, doc, doc.context ?? 1))).tokens;
    },
    image: async (image) => {
      await read();
      if (engine.images === undefined || !(await ownsImage(ref.sessionId, image))) return undefined;
      return engine.images.reader.read(ref.scope, image);
    },
    rename: async (title) => {
      const refused = title === null ? undefined : refusedTitle(title);
      if (refused !== undefined) throw new InvalidRequestError(refused);
      await engine.mutate(ref, renamed(title));
      return listedOne(engine, ref.scope, ref.sessionId);
    },
    delete: async () => {
      const { doc } = await read();
      if (doc.parent !== undefined) throw new SessionOwnedError(ref.sessionId);
      await remove(engine, ref);
    },
  };
}

/**
 * The session API on a `SessionStore`, for a server that runs its agents on its own durable engine. Each session's
 * work goes one step at a time through `advance`, which the app's driver calls, or the runtime's own loop in this
 * process when `start` is left out.
 */
export function createDurableRuntime<Ports>(options: DurableRuntimeOptions<Ports>): DurableRuntime {
  assertOneOf(options, "models", "modelsFor");
  assertOneOf(options, "ports", "portsFor");
  const engine = new Engine(options, (ref) => (options.start === undefined ? driver?.start(ref) : options.start(ref)));
  assertRunnable(engine.agents.values(), "durable");
  const roots = new Map<string, AgentDefinition>(options.agents.map((agent) => [agent.kind, agent]));
  const driver =
    options.start === undefined
      ? memoryDriver(
          (ref) => advance(engine, ref),
          (ref, error) => engine.report({ ...ref, kind: "advance_failed", error }),
        )
      : undefined;

  const createSession = async (
    scope: StorageScope,
    agent: AgentDefinition,
    sessionOptions: SessionOptions = {},
  ): Promise<SessionInfo> => {
    engine.checkOpen(scope);
    const { requestId } = sessionOptions;
    let doc: SessionDoc;
    try {
      doc = created(agent, sessionOptions, options.defaultModel);
    } catch (error) {
      // A retry of a known request gets its session whatever the other options say, even ones a deploy has made
      // invalid since.
      const known =
        requestId === undefined
          ? undefined
          : (await engine.store.list(scope)).find((stored) => stored.requestId === requestId);
      if (known === undefined) throw error;
      return listedOne(engine, scope, known.id);
    }
    const id = crypto.randomUUID();
    const stored = await engine.store.create(scope, { id, doc, ...(requestId !== undefined && { requestId }) });
    // A retry gets the session the first call made, as it is now.
    return stored.id === id ? infoOf(stored, "idle") : listedOne(engine, scope, stored.id);
  };

  return {
    get(agent: AgentDefinition | string, name: string): MotokoInstance {
      const kind = typeof agent === "string" ? agent : agent.kind;
      const known = roots.get(kind);
      if (known === undefined || (typeof agent !== "string" && agent !== known)) {
        throw new TypeError(`The runtime serves no agent of kind \`${kind}\``);
      }
      const scope = { kind, name };
      assertScope(scope);
      return {
        scope,
        agent: known,
        createSession: (sessionOptions) => createSession(scope, known, sessionOptions),
        listSessions: async () => {
          engine.checkOpen(scope);
          return listed(engine, scope);
        },
        usage: async () => {
          engine.checkOpen(scope);
          return sumSpent((await engine.store.list(scope)).map(({ doc }) => doc.spent ?? nothingSpent()));
        },
        session: (id) => sessionOf(engine, { scope, sessionId: id }, known),
        export: () => exportInstance(engine, scope),
        import: (snapshot) => importInstance(engine, scope, known, snapshot),
      };
    },
    async close(): Promise<void> {
      // Each provider session no other runtime holds is freed at once, or once its request in flight returns, which the
      // close then stops.
      providerSessions.closed(engine);
      engine.closing.abort();
      await driver?.close();
    },
    advance: (ref) => advance(engine, ref),
  };
}
