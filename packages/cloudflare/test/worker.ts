import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import { defineExtension, defineTool as definePiDurableTool } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { Agent } from "agents";
import { Lifecycle } from "agents/lifecycle";
import type { Connection, WSMessage } from "agents/lifecycle";
import { WebSockets } from "agents/websockets";
import { DurableObject, env } from "cloudflare:workers";
import * as z from "zod";

import {
  defineAgent,
  defineDeferredTool,
  defineTool,
  LeaseHeldError,
  ReplyNotPendingError,
  SessionNotFoundError,
} from "@chia1104/motoko-core";
import type { OutgoingReply, ReplyAddress, ReplyInput } from "@chia1104/motoko-core";
import type { PiInstance, MotokoStore } from "@chia1104/motoko-pi";
import { definePiTool } from "@chia1104/motoko-pi/tools";
import type { MotokoEvent } from "@chia1104/motoko-wire";

import { durableObjectStore, MotokoCapability } from "../src/index.ts";
import type { MotokoAuthorize, MotokoCall, MotokoCapabilityOptions } from "../src/index.ts";

export type Step =
  | { readonly text: string }
  | { readonly tool: string; readonly args: Parameters<typeof fauxToolCall>[1] }
  | { readonly error: string }
  | { readonly hold: true };

// Module state outlives an object's instance when `abortAllDurableObjects()` resets it.
const scripts = new Map<string, Step[]>();
const requests = new Map<string, number>();
const held = new Map<string, (text: string) => void>();
const authorized = new Map<string, (MotokoCall & { readonly connection: string })[]>();

function guard(name: string): MotokoAuthorize {
  return async (connection, call) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    authorized.set(name, [...(authorized.get(name) ?? []), { connection: connection.id, ...call }]);
    if (call.method === "abort") throw new Error("The app's check failed");
    return call.method !== "deleteSession";
  };
}

const heldLeases = new Set<string>();

function holdable(name: string, store: MotokoStore): MotokoStore {
  return {
    lease: (scope) => (heldLeases.has(name) ? Promise.reject(new LeaseHeldError(scope)) : store.lease(scope)),
    storage: (scope, lease) => store.storage(scope, lease),
  };
}

const commitGates = new Map<string, { reached: boolean; readonly opened: Promise<void>; readonly open: () => void }>();

function gated(name: string, store: MotokoStore): MotokoStore {
  return {
    lease: (scope) => store.lease(scope),
    async storage(scope, lease) {
      const storage = await store.storage(scope, lease);
      return new Proxy(storage, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
          return async (...args: Parameters<typeof storage.commit>) => {
            const gate = commitGates.get(name);
            if (gate !== undefined && !gate.reached) {
              gate.reached = true;
              await gate.opened;
            }
            return target.commit(...args);
          };
        },
      });
    },
  };
}

const readonlyUpgrade = (request: Request) => new URL(request.url).searchParams.has("readonly");

function answer(name: string, step: Step | undefined) {
  if (step === undefined) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "no scripted step" });
  if ("hold" in step) {
    return new Promise<string>((resolve) => held.set(name, resolve)).then((text) => fauxAssistantMessage(text));
  }
  if ("error" in step) return fauxAssistantMessage("", { stopReason: "error", errorMessage: step.error });
  if ("tool" in step) return fauxAssistantMessage(fauxToolCall(step.tool, step.args), { stopReason: "toolUse" });
  return fauxAssistantMessage(step.text);
}

function scriptedModels(name: () => string) {
  const faux = fauxProvider();
  const respond: FauxResponseFactory = () => {
    requests.set(name(), (requests.get(name()) ?? 0) + 1);
    return answer(name(), scripts.get(name())?.shift());
  };
  faux.setResponses(Array.from({ length: 64 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, model: { provider: faux.provider.id, modelId: faux.getModel().id } };
}

const shout = defineTool({
  name: "shout",
  description: "Say it louder",
  tier: "read",
  parameters: z.object({ text: z.string() }),
  async execute({ text }) {
    return { text: text.toUpperCase() };
  },
});

const save = definePiTool({
  name: "save",
  description: "Save a note",
  tier: "write",
  callers: ["model", "tools"],
  parameters: z.object({ text: z.string() }),
  async execute({ text }) {
    return { text: `Saved ${text}.` };
  },
});

const replyAddresses = new Map<string, ReplyAddress>();
const failingDeliveries = new Map<string, number>();
const deliveries = new Map<string, string[]>();

const relay = defineDeferredTool({
  name: "relay",
  description: "Ask another agent",
  tier: "read",
  parameters: z.object({ to: z.string(), session: z.string(), text: z.string() }),
  async start({ to, session, text }, { scope, requestId, replyTo }) {
    replyAddresses.set(scope.name, replyTo);
    if (to !== "") await env.MOTOKO.getByName(to).submit(session, text, requestId, replyTo);
  },
});

async function deliver(from: string, { to, text, isError }: OutgoingReply) {
  const failures = failingDeliveries.get(from) ?? 0;
  const seen = deliveries.get(from) ?? [];
  deliveries.set(from, seen);
  if (failures > 0) {
    failingDeliveries.set(from, failures - 1);
    seen.push("failed");
    throw new Error("The asking object cannot be reached");
  }
  const reply = { toolCallId: to.toolCallId, token: to.token, text, isError };
  seen.push(await env.MOTOKO.getByName(to.scope.name).reply(to.sessionId, reply));
}

export const assistant = defineAgent({
  kind: "assistant",
  instructions: "You answer.",
  tools: [shout, save, relay],
  policy: { requiresApproval: ["write"] },
});

export interface Transcript {
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
  readonly end: { readonly reason: string; readonly code?: string };
}

async function readUntil<T>(
  instance: PiInstance,
  sessionId: string,
  until: (event: MotokoEvent) => T | undefined,
  from?: string,
): Promise<{ readonly events: MotokoEvent[]; readonly found: T }> {
  const events: MotokoEvent[] = [];
  for await (const { event } of instance.session(sessionId).events({ from, signal: AbortSignal.timeout(10_000) })) {
    events.push(event);
    const found = until(event);
    if (found !== undefined) return { events, found };
  }
  throw new Error(`The stream ended first; read: ${events.map((event) => event.type).join(", ")}`);
}

async function transcript(instance: PiInstance, sessionId: string): Promise<Transcript> {
  const { events, found } = await readUntil(instance, sessionId, (event) =>
    event.type === "run:end"
      ? { reason: event.reason, ...(event.code !== undefined && { code: event.code }) }
      : undefined,
  );
  const messages = events.flatMap((event): Transcript["messages"] => {
    if (event.type === "user") return [{ role: "user", text: event.text }];
    if (event.type === "assistant:end" && event.text !== "") return [{ role: "assistant", text: event.text }];
    return [];
  });
  return { messages, end: found };
}

interface NotesState {
  readonly notes: readonly string[];
}

function echo(connection: Connection, message: WSMessage, seen: string[]) {
  if (typeof message !== "string") return;
  seen.push(message);
  const frame = JSON.parse(message) as { type?: string; text?: string };
  if (frame.type === "echo") connection.send(JSON.stringify({ type: "echoed", text: frame.text }));
}

type FixtureOptions = Pick<
  MotokoCapabilityOptions<unknown>,
  "closeIdleAfterMs" | "store" | "authorize" | "sessionOptions" | "wake" | "autoApprove" | "extensionsFor" | "onEvent"
>;

const heard = new Map<string, MotokoEvent[]>();

const badge = defineExtension({
  name: "badge",
  tools: [
    definePiDurableTool({
      name: "badge",
      description: "Whose object this is",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ output: [{ type: "text", text: "A badge" }] }),
    }),
  ],
});

const ownStore = (name: string, storage: DurableObjectStorage) =>
  durableObjectStore(storage, { kind: assistant.kind, name });

const fixtures = {
  idle: () => ({ closeIdleAfterMs: 200 }),
  coding: () => ({
    closeIdleAfterMs: 200,
    extensionsFor: () => [
      {
        extension: createCodemodeExtension({ sandbox: createInlineCodemodeSandbox(), models: false }),
        tier: () => "exec",
      },
    ],
  }),
  budgeted: () => ({ wake: { heartbeatMs: 60_000, waitBudgetMs: 300 } }),
  held: (name, storage) => ({ store: holdable(name, ownStore(name, storage)) }),
  gated: (name, storage) => ({ store: gated(name, ownStore(name, storage)) }),
  guarded: (name) => ({ authorize: guard(name) }),
  // SAFETY: an `authorize` in plain JavaScript that forgets to answer, which the type refuses.
  undecided: () => ({ authorize: (() => undefined) as unknown as MotokoAuthorize }),
  planned: () => ({
    sessionOptions: (connection: Connection) => ({ maxTurns: connection.id === "pro" ? 10 : 2, tools: ["save"] }),
  }),
  extended: (name) => ({
    autoApprove: ({ toolName }) => toolName === "save",
    extensionsFor: () => [{ extension: badge, tier: () => "read" }],
    onEvent: ({ event }) => void heard.set(name, [...(heard.get(name) ?? []), event]),
  }),
} satisfies Record<string, (name: string, storage: DurableObjectStorage) => FixtureOptions>;

export type Fixture = keyof typeof fixtures;

const FIXTURE_SEPARATOR = ":";

/** A fresh `MotokoTestAgent`'s name, which the object reads `fixture` back from. An object of another name is plain. */
export function objectName(fixture: Fixture): string {
  return `${fixture}${FIXTURE_SEPARATOR}${crypto.randomUUID()}`;
}

const isFixture = (word: string | undefined): word is Fixture => word !== undefined && Object.hasOwn(fixtures, word);

function fixtureOptions(name: string, storage: DurableObjectStorage): FixtureOptions {
  const [fixture] = name.split(FIXTURE_SEPARATOR, 1);
  return isFixture(fixture) ? fixtures[fixture](name, storage) : {};
}

export class MotokoTestAgent extends Agent<Cloudflare.Env, NotesState> {
  override initialState: NotesState = { notes: [] };
  readonly #faux = scriptedModels(() => this.name);
  readonly #seen: string[] = [];
  readonly motoko = new MotokoCapability({
    agent: assistant,
    models: this.#faux.models,
    defaultModel: this.#faux.model,
    ports: {},
    connections: this,
    deliverReply: (reply) => deliver(this.name, reply),
    wake: { heartbeatMs: 200 },
    ...fixtureOptions(this.name, this.ctx.storage),
  });

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.lifecycle.use(this.motoko);
  }

  override onMessage(connection: Connection, message: WSMessage): void {
    echo(connection, message, this.#seen);
  }

  override shouldConnectionBeReadonly(_connection: Connection, { request }: { request: Request }): boolean {
    return readonlyUpgrade(request);
  }

  async runsWith(sessionId: string): Promise<{ readonly maxTurns?: number; readonly tools: readonly string[] }> {
    const { maxTurns, tools } = await (await this.motoko.instance()).session(sessionId).settings();
    return { ...(maxTurns !== undefined && { maxTurns }), tools };
  }

  async authorized(): Promise<readonly (MotokoCall & { readonly connection: string })[]> {
    return authorized.get(this.name) ?? [];
  }

  async heard(): Promise<readonly MotokoEvent[]> {
    return heard.get(this.name) ?? [];
  }

  async seen(): Promise<readonly string[]> {
    return this.#seen;
  }

  async submitAndRead(sessionId: string, text: string, requestId: string, from: string): Promise<MotokoEvent[]> {
    const instance = await this.motoko.instance();
    const read = readUntil(instance, sessionId, (event) => event.type === "run:end" || undefined, from);
    await instance.session(sessionId).submit({ text, requestId });
    return (await read).events;
  }

  async holdLease(held: boolean): Promise<void> {
    if (held) heldLeases.add(this.name);
    else heldLeases.delete(this.name);
  }

  async holdNextCommit(): Promise<void> {
    const { promise: opened, resolve: open } = Promise.withResolvers<void>();
    commitGates.set(this.name, { reached: false, opened, open });
  }

  async commitHeld(): Promise<boolean> {
    return commitGates.get(this.name)?.reached ?? false;
  }

  async releaseCommit(): Promise<void> {
    commitGates.get(this.name)?.open();
    commitGates.delete(this.name);
  }

  async script(steps: readonly Step[]): Promise<void> {
    scripts.set(this.name, [...steps]);
  }

  async requests(): Promise<number> {
    return requests.get(this.name) ?? 0;
  }

  async release(text: string): Promise<boolean> {
    const resolve = held.get(this.name);
    held.delete(this.name);
    resolve?.(text);
    return resolve !== undefined;
  }

  async createSession(): Promise<string> {
    const instance = await this.motoko.instance();
    return (await instance.createSession()).id;
  }

  async submit(sessionId: string, text: string, requestId: string, replyTo?: ReplyAddress): Promise<string> {
    const instance = await this.motoko.instance();
    return (await instance.session(sessionId).submit({ text, requestId, replyTo })).submissionId;
  }

  async transcript(sessionId: string): Promise<Transcript> {
    return transcript(await this.motoko.instance(), sessionId);
  }

  /** Approves the call that waits for a decision in the session. */
  async approve(sessionId: string): Promise<void> {
    const instance = await this.motoko.instance();
    const { found } = await readUntil(instance, sessionId, (event) =>
      event.type === "approval:request" ? event.toolCallId : undefined,
    );
    await instance.session(sessionId).approve([{ toolCallId: found, approved: true }]);
  }

  async retryAt(sessionId: string): Promise<number> {
    const instance = await this.motoko.instance();
    const { found } = await readUntil(instance, sessionId, (event) =>
      event.type === "retry:wait" ? event.at : undefined,
    );
    return found;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await (await this.motoko.instance()).session(sessionId).delete();
  }

  async reply(sessionId: string, input: ReplyInput): Promise<string> {
    try {
      return (await (await this.motoko.instance()).session(sessionId).reply(input)).outcome;
    } catch (error) {
      if (error instanceof ReplyNotPendingError || error instanceof SessionNotFoundError) return "refused";
      throw error;
    }
  }

  async replyAddress(): Promise<ReplyAddress | undefined> {
    return replyAddresses.get(this.name);
  }

  async failDeliveries(count: number): Promise<void> {
    failingDeliveries.set(this.name, count);
  }

  async deliveries(): Promise<readonly string[]> {
    return deliveries.get(this.name) ?? [];
  }

  async listSessions(): Promise<string[]> {
    return (await (await this.motoko.instance()).listSessions()).map((session) => session.id);
  }

  async disposeMotoko(): Promise<void> {
    await this.motoko.dispose();
  }

  async instanceState(): Promise<string> {
    return (await this.motoko.instance()).state;
  }

  async storedEntries(sessionId: string): Promise<number> {
    const [row] = this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT count(*) AS count FROM motoko_entries WHERE conversation_id = ?",
        Number(sessionId),
      )
      .toArray();
    return row?.count ?? 0;
  }

  async armActive(): Promise<void> {
    const { wake } = this.motoko.host;
    if (wake.kind === "alarm") await wake.arm(this.motoko.scope, { active: true });
  }

  async wakeJob(): Promise<number | null> {
    const row = this.ctx.storage.sql
      .exec<{ time: number }>("SELECT time FROM cf_agents_jobs WHERE id = 'motoko-wake'")
      .toArray()[0];
    return row?.time ?? null;
  }

  async scheduleNote(note: string, seconds: number): Promise<void> {
    await this.schedule(seconds, "noted", { note });
  }

  async noted({ note }: { readonly note: string }): Promise<void> {
    this.setState({ notes: [...this.state.notes, note] });
  }

  async notes(): Promise<readonly string[]> {
    return this.state.notes;
  }
}

const conformance = defineAgent({ kind: "conformance", instructions: "You answer.", tools: [] });

export class MotokoConformanceObject extends DurableObject<Cloudflare.Env> {
  readonly motoko = new MotokoCapability({
    agent: conformance,
    models: createModels(),
    defaultModel: { provider: "conformance", modelId: "none" },
    ports: {},
  });
  readonly lifecycle = Lifecycle.install(this).use(this.motoko);
}

export class MotokoSocketObject extends DurableObject<Cloudflare.Env> {
  readonly #faux = scriptedModels(() => this.ctx.id.name ?? "");
  readonly #seen: string[] = [];
  readonly webSockets = new WebSockets({
    handlers: { onMessage: (connection, message) => echo(connection, message, this.#seen) },
    readonly: (_connection, { request }) => readonlyUpgrade(request),
  });
  readonly motoko = new MotokoCapability({
    agent: assistant,
    models: this.#faux.models,
    defaultModel: this.#faux.model,
    ports: {},
    connections: this.webSockets,
    // This object's clients read each event as the runtime gave it.
    present: (event) => event,
  });
  readonly lifecycle = Lifecycle.install(this).use(this.motoko).use(this.webSockets);

  async script(steps: readonly Step[]): Promise<void> {
    scripts.set(this.ctx.id.name ?? "", [...steps]);
  }

  async seen(): Promise<readonly string[]> {
    return this.#seen;
  }

  async requests(): Promise<number> {
    return requests.get(this.ctx.id.name ?? "") ?? 0;
  }
}
