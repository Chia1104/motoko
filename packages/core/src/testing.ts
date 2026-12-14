import { createModels } from "@earendil-works/pi-ai/models";
import type { Models } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import type { AgentDefinition, ModelRef } from "./agent.ts";
import { ReplyNotPendingError, SessionNotFoundError } from "./errors.ts";
import type { ImageStoreOptions } from "./images.ts";
import type { MotokoRuntime, DeliverReply, OutgoingReply } from "./session.ts";
import { answersCases } from "./testing/answers.ts";
import { fail, show, caseAgent, extractorAgent, testImageStore } from "./testing/harness.ts";
import type { Asking, RuntimeCase } from "./testing/harness.ts";
import { imagesCases } from "./testing/images.ts";
import { inputsCases } from "./testing/inputs.ts";
import { persistenceCases } from "./testing/persistence.ts";
import { repliesCases } from "./testing/replies.ts";
import { sessionsCases } from "./testing/sessions.ts";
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
      runner.it(title, async () => {
        const faux = fauxProvider();
        const models = createModels();
        models.setProvider(faux.provider);
        const defaultModel = { provider: faux.provider.id, modelId: faux.getModel().id };
        const lastMessages: string[] = [];
        const ran: string[] = [];
        const { promise: released, resolve: release } = Promise.withResolvers<void>();
        const asking: Asking = { asked: [], cancelled: [] };
        const agent = caseAgent(ran, released, asking);
        const extractor = extractorAgent(ran);
        const script = (steps: readonly FauxResponseStep[]) =>
          faux.setResponses(
            steps.map((step): FauxResponseStep => async (context, options, state, model) => {
              lastMessages.push(show(context.messages.at(-1)));
              return typeof step === "function" ? step(context, options, state, model) : step;
            }),
          );
        let current: MotokoRuntime | undefined;
        const delivered: OutgoingReply[] = [];
        const deliverReply: DeliverReply = async (reply) => {
          delivered.push(reply);
          const { to, text, isError } = reply;
          try {
            const session = current!.get(to.scope.kind, to.scope.name).session(to.sessionId);
            await session.reply({ toolCallId: to.toolCallId, token: to.token, text, isError });
          } catch (error) {
            if (!refusedForGood(error)) throw error;
          }
        };
        const images = testImageStore();
        const setup: RuntimeConformanceSetup = {
          agents: [agent, extractor],
          models,
          defaultModel,
          deliverReply,
          // Retries a millisecond apart, so a case of a failing store takes no longer than one of a working store.
          ...(title in imagesCases && { images: { store: images, retry: { firstMs: 1, maxMs: 1 } } }),
        };
        await withRuntime(async (open) => {
          const name = crypto.randomUUID();
          const start = (agents: readonly AgentDefinition[]) => {
            current = open({ ...setup, agents });
            const own = agents.find(({ kind }) => kind === agent.kind) ?? fail(`No agent of kind ${agent.kind}`);
            return { runtime: current, instance: current.get(own, name) };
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
              defaultModel,
              release,
              asked: asking.asked,
              cancelled: asking.cancelled,
              whenAsked: (onStart) => {
                asking.onStart = onStart;
              },
              delivered,
              images,
              deployed: (change) => caseAgent(ran, released, asking, change),
              async reopen(agents = setup.agents) {
                await current?.close();
                return start(agents);
              },
            });
          } finally {
            await current?.close();
          }
        });
      });
    }
  });
}
