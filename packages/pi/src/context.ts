import { operationSignal } from "@earendil-works/pi-ai/utils/abort";
import { defineExtension, section } from "@earendil-works/pi-durable";

import type { AppExtension, ContextInput, ContextSession } from "./engine/extensions.ts";
import { contextSession } from "./engine/inputs.ts";
import { SessionsDoc } from "./engine/sessions.ts";

/** What a context's `system` gets for one model request. */
export interface SystemContext {
  readonly session: ContextSession;
  /** Aborts when the request is stopped, because the run is aborted or the instance closes. */
  readonly signal: AbortSignal;
}

export interface ContextSpec {
  /**
   * Names the app extension, and tags what it adds as `<name>…</name>`. It is lowercase letters, digits, `_` and `-`,
   * from a letter, and not `instructions`, which pi-durable keeps for its own section.
   */
  readonly name: string;
  /** The agent kinds whose sessions take it, as an app extension's `agents`. Default: the instance's own agent. */
  readonly agents?: readonly string[];
  /**
   * A section of the system prompt, rendered before each model request of a session, in selection order before the
   * agent's instructions. pi-durable sends it again only when its text changes. `undefined` or `""` leaves it out.
   */
  system?(request: SystemContext): string | undefined | Promise<string | undefined>;
  /**
   * The context of each input a session takes, resolved once before the input is admitted and stored with it, after
   * its text, so every later request reads it there. `undefined` or `""` adds none, and a throw admits nothing.
   */
  input?(input: ContextInput): string | undefined | Promise<string | undefined>;
}

const NAME = /^[a-z][a-z0-9_-]*$/;
/** pi-durable renders a conversation's own instructions as the section `instructions`. */
const RESERVED = "instructions";

const tagged = (name: string, text: string | undefined) =>
  text === undefined || text === "" ? undefined : `<${name}>\n${text}\n</${name}>`;

/**
 * An app extension, for `extensionsFor`, that adds the app's context to a session's requests: `system` to the system
 * prompt of each request, and `input` to each input, once, where it stays.
 */
export function defineContext(spec: ContextSpec): AppExtension {
  const { name, agents } = spec;
  if (!NAME.test(name)) throw new TypeError(`Context name \`${name}\` must match ${NAME}`);
  if (name === RESERVED) throw new TypeError(`Context name \`${name}\` is pi-durable's own section`);
  if (spec.system === undefined && spec.input === undefined) {
    throw new TypeError(`Context \`${name}\` needs a \`system\`, an \`input\` or both`);
  }
  const system = spec.system?.bind(spec);
  const input = spec.input?.bind(spec);
  return {
    extension: defineExtension({
      name,
      ...(system !== undefined && {
        sections: [
          section(name, async ({ conversationId, read }, context) => {
            const sessionId = String(conversationId);
            const metadata = (await read.snapshot(SessionsDoc, context))?.sessions[sessionId]?.metadata;
            const text = await system({
              session: contextSession(sessionId, metadata),
              signal: operationSignal(context.abortSignal),
            });
            return text === "" ? undefined : text;
          }),
        ],
      }),
    }),
    ...(input !== undefined && { context: async (given: ContextInput) => tagged(name, await input(given)) }),
    ...(agents !== undefined && { agents }),
  };
}
