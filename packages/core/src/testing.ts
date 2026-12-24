import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Models } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import type { AgentDefinition, ModelRef } from "./agent.ts";
import { ReplyNotPendingError, SessionNotFoundError } from "./errors.ts";
import type { ImageStoreOptions } from "./images.ts";
import type { ApprovalCall, AutoApprove, MotokoRuntime, DeliverReply, OutgoingReply } from "./session.ts";
import { answersCases } from "./testing/answers.ts";
import { delegatesCases } from "./testing/delegates.ts";
import { fail, show, caseAgent, extractorAgent, newCouncil, testImageStore } from "./testing/harness.ts";
import type { AgentChange, Approval, Asking, Requested, RuntimeCase } from "./testing/harness.ts";
import { imagesCases } from "./testing/images.ts";
import { inputsCases } from "./testing/inputs.ts";
import { persistenceCases } from "./testing/persistence.ts";
import { recoveryCases } from "./testing/recovery.ts";
import { repliesCases } from "./testing/replies.ts";
import { sessionsCases } from "./testing/sessions.ts";
import { givingBack, snapshotCases } from "./testing/snapshots.ts";
import { stateCases } from "./testing/state.ts";
import { toolsCases } from "./testing/tools.ts";
import { usageCases } from "./testing/usage.ts";

export { registerImageStoreConformance } from "./testing/image-store.ts";
export type { ImageStoreProvider } from "./testing/image-store.ts";

/** The test runner's `describe` and `it`, such as Vitest's. */
export interface ConformanceRunner {
  readonly describe: (name: string, body: () => void) => void;
  readonly it: (name: string, body: () => Promise<void>) => void;
}

/**
 * What a runtime under test serves: the suite's agents, and pi-ai model access whose replies the suite scripts. Give
 * a new session `defaultModel` when neither it nor its agent names one. The suite's tools use no ports.
 * `deliverReply` delivers an ask's answer to the asking session, in the same runtime.
 */
export interface RuntimeConformanceSetup {
  readonly agents: readonly AgentDefinition[];
  readonly models: Models;
  readonly defaultModel: ModelRef;
  readonly deliverReply: DeliverReply;
  /**
   * Decides the calls that the session's rule or the agent's policy gates, as the runtime's `autoApprove` option says.
   * The session contract's cases give one that asks the operator until a case decides otherwise.
   */
  readonly autoApprove?: AutoApprove;
  /**
   * Given in the cases of the image store alone: the runtime keeps the images of messages and tool results in its
   * store, as its `images` option says.
   */
  readonly images?: ImageStoreOptions;
}

/**
 * Makes a runtime from `setup` on the storage the provider keeps for one case. The suite closes each runtime it opens,
 * and opens the next only once the one before it closed, so a runtime opened again is the app started again on the
 * same storage, after a restart or with new definitions.
 */
export type OpenRuntime = (setup: RuntimeConformanceSetup) => MotokoRuntime;

/** Calls `use` once with a way to make runtimes on one new storage, then cleans up whatever that storage holds. */
export type RuntimeConformanceProvider = (use: (open: OpenRuntime) => Promise<void>) => Promise<void>;

const refusedForGood = (error: unknown) =>
  error instanceof ReplyNotPendingError || error instanceof SessionNotFoundError;

const cases: Record<string, RuntimeCase> = {
  ...sessionsCases,
  ...toolsCases,
  ...stateCases,
  ...delegatesCases,
  ...repliesCases,
  ...inputsCases,
  ...answersCases,
  ...usageCases,
  ...imagesCases,
  ...persistenceCases,
};

/**
 * Registers the cases of the session contract under `name`. The contract is `MotokoRuntime`, `MotokoInstance` and
 * `MotokoSession` in `session.ts`. Each case opens a runtime on a new storage of `withRuntime`'s, and works on an
 * instance whose name no other case uses, so cases never share data, even on a shared database. A case of what a
 * runtime keeps closes it and opens another on the same storage, as an app does after a restart or a deploy. The model
 * is pi-ai's faux provider, so the cases run offline. They test only what every runtime must do; a runtime's own
 * lifecycle stays in its own tests.
 */
export function registerRuntimeConformance(
  runner: ConformanceRunner,
  name: string,
  withRuntime: RuntimeConformanceProvider,
): void {
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(cases)) {
      runner.it(title, () =>
        runCase(title in imagesCases, (use) => withRuntime((open) => use((setup) => ({ runtime: open(setup) }))), run),
      );
    }
  });
}

/**
 * A runtime the recovery suite crashes. `crash` stops it as a process that died stops: it writes nothing more and lets
 * go of nothing, the requests it has in flight never return, and its leases expire, so another runtime may take over its
 * storage at once. `recover` makes a runtime opened after a crash carry on what the crashed one left, as the app does as
 * it starts: motoko-pi's `recover()`, or the app's driver starting the sessions it drives.
 */
export interface RecoveringRuntime {
  readonly runtime: MotokoRuntime;
  crash(): Promise<void>;
  recover(): Promise<void>;
}

/**
 * Calls `use` once with a way to make runtimes that crash on one new storage, then cleans up whatever that storage
 * holds. The suite closes every runtime it makes, a crashed one too.
 */
export type RecoveryConformanceProvider = (
  use: (open: (setup: RuntimeConformanceSetup) => RecoveringRuntime) => Promise<void>,
) => Promise<void>;

/**
 * Registers the cases of work a crash cuts off under `name`: a runtime crashes in the middle of a run, another opens on
 * the same storage and recovers, and the work goes on as the contract says. How a runtime recovers depends on where it
 * runs, so it is a suite of its own, whose provider says how to crash a runtime and how to recover.
 */
export function registerRecoveryConformance(
  runner: ConformanceRunner,
  name: string,
  withRuntime: RecoveryConformanceProvider,
): void {
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(recoveryCases)) {
      runner.it(title, () => runCase(false, withRuntime, run));
    }
  });
}

/**
 * Registers the cases of an instance's snapshot under `name`: an instance's sessions, made on a runtime of `from`'s,
 * exported, and imported into a runtime of `to`'s, which shows and runs them as the first did. Run it with a provider
 * of each runtime as `from` and as `to`, so a snapshot of either goes to either.
 */
export function registerSnapshotConformance(
  runner: ConformanceRunner,
  name: string,
  from: RuntimeConformanceProvider,
  to: RuntimeConformanceProvider,
): void {
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(snapshotCases)) {
      runner.it(title, async () => {
        const { models, defaultModel, script, requests } = scripted();
        const ran: string[] = [];
        const asking: Asking = { asked: [], cancelled: [] };
        const approvals: Approval[] = [];
        const requestIds: string[] = [];
        const council = newCouncil();
        const agent = caseAgent(ran, Promise.withResolvers<void>().promise, asking, approvals, requestIds, council);
        const images = testImageStore();
        const setup: RuntimeConformanceSetup = {
          agents: [agent, extractorAgent(ran)],
          models,
          defaultModel,
          // An ask's answer reaches its asker, which no case holds.
          deliverReply: async () => undefined,
          // A call with the key `auto` runs without an operator, so a case can carry the decision.
          autoApprove: ({ args }) => args.key === "auto",
          // No image is kept in memory, so a runtime reads an image its store lost as lost.
          images: { store: images, retry: { firstMs: 1, maxMs: 1 }, cacheBytes: 0 },
        };
        await from((openSource) =>
          to(async (openTarget) => {
            const source = openSource(setup);
            let target = givingBack(openTarget(setup));
            try {
              const instance = source.get(agent, crypto.randomUUID());
              const redeploy = async (change?: AgentChange) => {
                await target.close();
                const deployed = caseAgent(
                  ran,
                  Promise.withResolvers<void>().promise,
                  asking,
                  approvals,
                  requestIds,
                  council,
                  change,
                );
                target = givingBack(openTarget({ ...setup, agents: [deployed, extractorAgent(ran)] }));
                return target;
              };
              const imported = target.get(agent, crypto.randomUUID());
              await run({ instance, source, target, imported, agent, ran, script, requests, images, redeploy });
            } finally {
              await source.close();
              await target.close();
            }
          }),
        );
      });
    }
  });
}

/**
 * pi-ai model access whose replies a case scripts, with a second model that reasons: the text of the newest message of
 * each request, the model and thinking level of each, and each request's messages but its system prompt and tools, as a
 * provider sends them, without their times.
 */
function scripted() {
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-reasoning", reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const defaultModel = { provider: faux.provider.id, modelId: faux.getModel().id };
  const reasoningModel = { provider: faux.provider.id, modelId: "faux-reasoning" };
  const lastMessages: string[] = [];
  const requested: Requested[] = [];
  const requests: Message[][] = [];
  const script = (steps: readonly FauxResponseStep[]) =>
    faux.setResponses(
      steps.map((step): FauxResponseStep => async (context, options, state, model) => {
        lastMessages.push(show(context.messages.at(-1)));
        requested.push({
          modelId: model.id,
          ...(options?.reasoning !== undefined && { reasoning: options.reasoning }),
        });
        requests.push(
          context.messages.flatMap((message): Message[] => {
            if (message.role === "system") return [];
            // What a provider sends of a tool's result: a runtime's own fields of it, such as how long it ran, it
            // does not.
            if (message.role === "toolResult") {
              const { toolCallId, toolName, content, isError } = message;
              return [{ role: message.role, toolCallId, toolName, content, isError, timestamp: 0 }];
            }
            return [{ ...message, timestamp: 0 }];
          }),
        );
        return typeof step === "function" ? step(context, options, state, model) : step;
      }),
    );
  return { models, defaultModel, reasoningModel, script, lastMessages, requested, requests };
}

type Opened = Partial<RecoveringRuntime> & Pick<RecoveringRuntime, "runtime">;

/** Runs one case: the suite's agents and scripted models, and a runtime on a new storage of the provider's. */
async function runCase(
  withImages: boolean,
  withRuntime: (use: (open: (setup: RuntimeConformanceSetup) => Opened) => Promise<void>) => Promise<void>,
  run: RuntimeCase,
): Promise<void> {
  const { models, defaultModel, reasoningModel, script, lastMessages, requested } = scripted();
  const ran: string[] = [];
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const asking: Asking = { asked: [], cancelled: [] };
  const approvals: Approval[] = [];
  const requestIds: string[] = [];
  const council = newCouncil();
  const agent = caseAgent(ran, released, asking, approvals, requestIds, council);
  const extractor = extractorAgent(ran);
  let current: Opened | undefined;
  const opened: Opened[] = [];
  const delivered: OutgoingReply[] = [];
  // Deliveries that a crash cuts off: they wait until it, then fail, as a crashed process's requests do.
  let held: PromiseWithResolvers<never> | undefined;
  const deliverReply: DeliverReply = async (reply) => {
    delivered.push(reply);
    if (held !== undefined) await held.promise;
    const { to, text, isError } = reply;
    try {
      const session = current!.runtime.get(to.scope.kind, to.scope.name).session(to.sessionId);
      await session.reply({ toolCallId: to.toolCallId, token: to.token, text, isError });
    } catch (error) {
      if (!refusedForGood(error)) throw error;
    }
  };
  const images = testImageStore();
  const checked: ApprovalCall[] = [];
  let check: AutoApprove = () => false;
  const setup: RuntimeConformanceSetup = {
    agents: [agent, extractor],
    models,
    defaultModel,
    deliverReply,
    autoApprove: (call) => {
      checked.push(call);
      return check(call);
    },
    // Retries a millisecond apart, so a case of a failing store takes no longer than one of a working store.
    ...(withImages && { images: { store: images, retry: { firstMs: 1, maxMs: 1 } } }),
  };
  await withRuntime(async (open) => {
    const name = crypto.randomUUID();
    const start = (agents: readonly AgentDefinition[]) => {
      current = open({ ...setup, agents });
      opened.push(current);
      const own = agents.find(({ kind }) => kind === agent.kind) ?? fail(`No agent of kind ${agent.kind}`);
      return { runtime: current.runtime, instance: current.runtime.get(own, name) };
    };
    try {
      const { runtime, instance } = start(setup.agents);
      await run({
        runtime,
        instance,
        agent,
        extractor,
        ran,
        script,
        lastMessages,
        requested,
        defaultModel,
        reasoningModel,
        release,
        asked: asking.asked,
        cancelled: asking.cancelled,
        whenAsked: (onStart) => {
          asking.onStart = onStart;
        },
        council,
        checked,
        approvals,
        requestIds,
        autoApprove: (next) => {
          check = next;
        },
        delivered,
        images,
        deployed: (change) => caseAgent(ran, released, asking, approvals, requestIds, council, change),
        async reopen(agents = setup.agents) {
          await current?.runtime.close();
          return start(agents);
        },
        holdDeliveries() {
          held ??= Promise.withResolvers<never>();
          held.promise.catch(() => undefined);
        },
        async crash() {
          const crashed = current;
          if (crashed?.crash === undefined || crashed.recover === undefined) fail("This suite crashes no runtime");
          await crashed.crash();
          held?.reject(new Error("The process that sent this delivery crashed"));
          held = undefined;
          const next = start(setup.agents);
          await current?.recover?.();
          return next;
        },
      });
    } finally {
      for (const { runtime } of opened.reverse()) await runtime.close();
    }
  });
}
