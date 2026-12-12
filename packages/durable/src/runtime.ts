import {
  assertRunnable,
  assertScope,
  BudgetExceededError,
  InvalidRequestError,
  nothingSpent,
  overBudget,
  refusedAsk,
  refusedImages,
  refusedTitle,
  SessionNotFoundError,
  SessionOwnedError,
  sumSpent,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  MotokoInstance,
  MotokoRuntime,
  MotokoSession,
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
  renamed,
  replied,
  submitted,
  withdrawn,
} from "./engine/calls.ts";
import { familySpent, infoOf, ownSubmission } from "./engine/doc.ts";
import { Engine } from "./engine/engine.ts";
import { events, wait } from "./engine/readers.ts";
import { advance } from "./engine/step.ts";
import type { DurableRuntimeOptions } from "./options.ts";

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
 * Throws `BudgetExceededError` for an input to a session that spent its budget. A request admitted already passes, so
 * its retry returns the first submission.
 */
async function refuseOverBudget(engine: Engine, ref: SessionRef, requestId: string): Promise<void> {
  const stored = await engine.store.read(ref.scope, ref.sessionId);
  const budget = stored?.doc.budget;
  if (budget === undefined || ownSubmission(stored!.doc.submissions, requestId) !== undefined) return;
  const spent = overBudget(budget, familySpent(await engine.store.list(ref.scope), ref.sessionId));
  if (spent !== undefined) throw new BudgetExceededError(ref.sessionId, spent);
}

async function submit(engine: Engine, ref: SessionRef, input: SubmitInput): Promise<SubmitResult> {
  const refused =
    input.replyTo === undefined ? refusedImages(input) : refusedAsk(input, engine.options.deliverReply !== undefined);
  if (refused !== undefined) throw new InvalidRequestError(refused);
  await refuseOverBudget(engine, ref, input.requestId);
  return engine.mutate(ref, submitted(input));
}

/** Deletes the session and, first, the child sessions its delegates' calls made. */
async function remove(engine: Engine, ref: SessionRef): Promise<void> {
  const sessions = await engine.store.list(ref.scope);
  const removeWithChildren = async (sessionId: string) => {
    for (const { id, doc } of sessions) if (doc.parent?.sessionId === sessionId) await removeWithChildren(id);
    await engine.store.delete(ref.scope, sessionId);
    engine.publish({ scope: ref.scope, sessionId }, { type: "changed" });
  };
  await removeWithChildren(ref.sessionId);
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
    submit: (input) => submit(engine, ref, input),
    continue: async (input) => {
      await refuseOverBudget(engine, ref, input.requestId);
      return engine.mutate(ref, continued(input));
    },
    withdraw: (submissionId) => engine.mutate(ref, withdrawn(submissionId)),
    wait: (submissionId, options) => wait(engine, ref, submissionId, options?.signal),
    events: (options) => events(engine, ref, options),
    approve: (decisions) => engine.mutate(ref, approved(decisions)),
    reply: (input) => engine.mutate(ref, replied(input)),
    abort: () => engine.mutate(ref, aborted),
    compact: (options = {}) => engine.mutate(ref, compactionStarted(options)),
    configure: (change) => engine.mutate(ref, configured(agent, change, engine.options.defaultModel)),
    settings: async (): Promise<SessionSettings> => {
      const { doc } = await read();
      return {
        model: doc.model,
        thinkingLevel: engine.thinkingLevel(doc),
        ...(doc.maxTurns !== undefined && { maxTurns: doc.maxTurns }),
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
    rename: (title) => {
      const refused = title === null ? undefined : refusedTitle(title);
      if (refused !== undefined) return Promise.reject(new InvalidRequestError(refused));
      return engine.mutate(ref, renamed(title));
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
  const engine = new Engine(options as DurableRuntimeOptions<unknown>, (ref) =>
    options.start === undefined ? driver?.start(ref) : options.start(ref),
  );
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
    const stored = await engine.store.create(scope, {
      id: crypto.randomUUID(),
      doc: created(agent, sessionOptions, options.defaultModel),
      ...(sessionOptions.requestId !== undefined && { requestId: sessionOptions.requestId }),
    });
    return infoOf(stored);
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
          return (await engine.store.list(scope)).filter(({ doc }) => doc.parent === undefined).map(infoOf);
        },
        usage: async () => {
          engine.checkOpen(scope);
          return sumSpent((await engine.store.list(scope)).map(({ doc }) => doc.spent ?? nothingSpent()));
        },
        session: (id) => sessionOf(engine, { scope, sessionId: id }, known),
      };
    },
    async close(): Promise<void> {
      engine.closing.abort();
      await driver?.close();
    },
    advance: (ref) => advance(engine, ref),
  };
}
