import { createModels } from "@earendil-works/pi-ai/models";
import type { Models } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import type { AgentDefinition, ModelRef } from "./agent.ts";
import { ReplyNotPendingError, SessionNotFoundError } from "./errors.ts";
import type { ImageStoreOptions } from "./images.ts";
import type { MotokoRuntime, DeliverReply, OutgoingReply } from "./session.ts";
import { answersCases } from "./testing/answers.ts";
import { show, caseAgent, extractorAgent, testImageStore } from "./testing/harness.ts";
import type { Asking, RuntimeCase } from "./testing/harness.ts";
import { imagesCases } from "./testing/images.ts";
import { inputsCases } from "./testing/inputs.ts";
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

/** Calls `use` once with a runtime made from `setup`, then closes it and cleans up whatever it holds. */
export type RuntimeConformanceProvider = (
  setup: RuntimeConformanceSetup,
  use: (runtime: MotokoRuntime) => Promise<void>,
) => Promise<void>;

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
};

/**
 * Registers the cases of the session contract under `name`. The contract is `MotokoRuntime`, `MotokoInstance` and
 * `MotokoSession` in `session.ts`. Each case makes a fresh runtime with `withRuntime` and works on an instance whose
 * name no other case uses, so cases never share data, even on a shared database. The model is pi-ai's faux provider,
 * so the cases run offline. They test only what every runtime must do; a runtime's own lifecycle stays in its own
 * tests.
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
        await withRuntime(setup, async (runtime) => {
          current = runtime;
          const instance = runtime.get(agent, crypto.randomUUID());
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
          });
        });
      });
    }
  });
}
