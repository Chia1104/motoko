import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import * as z from "zod";

import { foldEvents, publicEvent } from "@chia1104/motoko-wire";
import type { ChildSession, MotokoEvent, ReplyAddress, StreamItem } from "@chia1104/motoko-wire";

import { defineAgent } from "../agent.ts";
import type { AgentDefinition, ModelRef } from "../agent.ts";
import { modelCallId } from "../history.ts";
import type { ImageStore } from "../images.ts";
import type { JsonValue } from "../json.ts";
import type {
  ApprovalCall,
  AutoApprove,
  MotokoInstance,
  MotokoRuntime,
  MotokoSession,
  OutgoingReply,
} from "../session.ts";
import { defineState } from "../state.ts";
import { defineDeferredTool, defineDelegate, defineTool } from "../tool.ts";
import type {
  ApprovedBy,
  DeferredContext,
  DelegateAnswer,
  DelegateTasks,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from "../tool.ts";

const TIMEOUT_MS = 10_000;

export function fail(message: string): never {
  throw new Error(message);
}

export const show = (value: unknown) => JSON.stringify(value) ?? String(value);

export function sameAsJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const entries = (value: object) => Object.entries(value).filter(([, item]) => item !== undefined);
  const left = entries(a);
  const right = new Map(entries(b));
  return left.length === right.size && left.every(([key, item]) => right.has(key) && sameAsJson(item, right.get(key)));
}

export function assertEqual(actual: unknown, expected: unknown, what: string): void {
  if (!sameAsJson(actual, expected)) fail(`${what}: expected ${show(expected)}, got ${show(actual)}`);
}

export function assertSameText(actual: readonly string[], expected: readonly string[], what: string): void {
  if (actual.length !== expected.length) fail(`${what}: expected ${expected.length} messages, got ${actual.length}`);
  for (const [index, text] of expected.entries()) {
    const got = actual[index] ?? "";
    if (got === text) continue;
    let at = 0;
    while (got[at] === text[at]) at += 1;
    const around = (value: string) => show(value.slice(Math.max(at - 40, 0), at + 40));
    fail(`${what}: message ${index} differs at character ${at}: expected ${around(text)}, got ${around(got)}`);
  }
}

export const textOfMessage = (message: Message): string =>
  message.role === "system"
    ? getSystemMessageText(message)
    : typeof message.content === "string"
      ? message.content
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

export async function assertRejects(
  operation: () => Promise<unknown>,
  type: abstract new (...args: never[]) => Error,
  what: string,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof type) return;
    fail(`${what}: expected a ${type.name}, got ${String(error)}`);
  }
  fail(`${what}: expected a ${type.name}, but it resolved`);
}

export async function readUntil(
  session: MotokoSession,
  until: (event: MotokoEvent) => boolean,
  from?: string,
): Promise<StreamItem[]> {
  const items: StreamItem[] = [];
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for await (const item of session.events({ ...(from !== undefined && { from }), signal })) {
    items.push(item);
    if (until(item.event)) return items;
  }
  return fail(`The stream ended first; read ${show(items.map((item) => item.event.type))}`);
}

/** The session's events after `from` up to its newest commit, as `live: false` reads them, and fails if they never end. */
export async function readToNow(session: MotokoSession, from?: string): Promise<StreamItem[]> {
  const items: StreamItem[] = [];
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const options = { ...(from !== undefined && { from }), live: false, signal };
  for await (const item of session.events(options)) items.push(item);
  if (signal.aborted) fail(`the stream never ended; it read ${show(items.map((item) => item.event.type))}`);
  return items;
}

/** The unique id of the newest call of `session` that the model gave the id `given`. */
export async function callId(session: MotokoSession, given: string): Promise<string> {
  const calls = (await readToNow(session)).flatMap(({ event }) =>
    event.type === "tool:start" && modelCallId(event.toolCallId) === given ? [event.toolCallId] : [],
  );
  return calls.at(-1) ?? fail(`the session has no call ${given}`);
}

/** Whether an event asks an operator about a call the model gave the id `given`. */
export const asksAbout = (given: string) => (event: MotokoEvent) =>
  event.type === "approval:request" && modelCallId(event.toolCallId) === given;

/** Resolves once `condition` holds, as checked every few milliseconds, and fails if it does not hold in time. */
export async function eventually(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!condition()) {
    if (Date.now() > deadline) fail(`${what} never came`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const isRunEnd = (event: MotokoEvent) => event.type === "run:end";
export const runEnds = (count: number) => {
  let seen = 0;
  return (event: MotokoEvent) => isRunEnd(event) && ++seen === count;
};

export const replayedEvents = (items: readonly StreamItem[]) =>
  items
    .map((item) => item.event)
    .filter(
      (event) =>
        event.type !== "assistant:start" &&
        event.type !== "assistant:delta" &&
        event.type !== "tool:draft" &&
        event.type !== "tool:update" &&
        event.type !== "queue",
    );

export const typesOf = (items: readonly StreamItem[]) => replayedEvents(items).map((event) => event.type);

export const runEndsOf = (items: readonly StreamItem[]) => replayedEvents(items).filter(isRunEnd);

export const inputsOf = (items: readonly StreamItem[]) =>
  replayedEvents(items).flatMap((event) => (event.type === "user" ? [{ text: event.text, steer: event.steer }] : []));

export const foldItems = (items: readonly StreamItem[]) => foldEvents(items.map((item) => item.event));

export const eventOf = <T extends MotokoEvent["type"]>(items: readonly StreamItem[], type: T) =>
  items.map((item) => item.event).find((event): event is Extract<MotokoEvent, { type: T }> => event.type === type);

/** The errors of the calls' ends, as a client reads them. */
export const shownErrors = (items: readonly StreamItem[]) =>
  items.flatMap(({ event }) => {
    const shown = publicEvent(event);
    return shown.type === "tool:end" && shown.error !== undefined ? [shown.error] : [];
  });

const KEEP_RECENT_TOKENS = 20_000;
const LONG_MESSAGE_TOKENS = KEEP_RECENT_TOKENS + 3_000;
const CHARS_PER_TOKEN = 3.5;
const FILLER = "apples and pears ";

/** A message longer than a compaction keeps, which `marker` starts. */
export const long = (marker: string) =>
  `${marker} ${FILLER.repeat(Math.ceil((LONG_MESSAGE_TOKENS * CHARS_PER_TOKEN) / FILLER.length))}`;

/** A 1×1 PNG. */
export const PIXEL = {
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
} as const;

export const showsChild = (event: MotokoEvent) => event.type === "tool:update" && event.children !== undefined;

/**
 * The child sessions the newest call the model gave the id `given` shows once `items` are folded, in the order of its
 * tasks.
 */
export function childrenOf(items: readonly StreamItem[], given: string): readonly ChildSession[] {
  const view = foldItems(items);
  const call = view.items.findLast((item) => item.kind === "tool" && modelCallId(item.toolCallId) === given);
  return (call?.kind === "tool" ? call.children : undefined) ?? fail(`call ${given} names no child session`);
}

/** The one child session the newest call the model gave the id `given` shows. */
export function childOf(items: readonly StreamItem[], given: string): string {
  const children = childrenOf(items, given);
  assertEqual(children.length, 1, `the child sessions of call ${given}`);
  return children[0]!.sessionId;
}

interface Case {
  readonly runtime: MotokoRuntime;
  readonly instance: MotokoInstance;
  readonly agent: AgentDefinition;
  /** An agent with an `output`, whose policy gates every tool. */
  readonly extractor: AgentDefinition;
  readonly ran: string[];
  script(steps: readonly FauxResponseStep[]): void;
  readonly lastMessages: string[];
  /** What each model request read, but its system prompt and tools, without any message's time. */
  readonly requests: readonly (readonly Message[])[];
  /** Each model request's model and thinking level, in order. */
  readonly requested: Requested[];
  release(): void;
  readonly defaultModel: ModelRef;
  /** A second model of the scripted provider, which reasons, so a request to it carries its thinking level. */
  readonly reasoningModel: ModelRef;
  readonly asked: Asked[];
  readonly cancelled: Asked[];
  whenAsked(onStart: (asked: Asked) => Promise<void>): void;
  readonly council: Council;
  /** The calls the runtime's `autoApprove` was asked about, in order. */
  readonly checked: ApprovalCall[];
  /** Each run of a call of `lookup`, `remove` or `erase`, in order, with who approved it. */
  readonly approvals: Approval[];
  /** The `requestId` of each of those runs. */
  readonly requestIds: string[];
  /** Decides, as the runtime's `autoApprove`, the calls it is asked about from now on. Until then, it says `false`. */
  autoApprove(check: AutoApprove): void;
  readonly delivered: OutgoingReply[];
  /** The image store, which the runtime keeps images in only in the cases of the image store. */
  readonly images: TestImageStore;
  /**
   * The case's agent as a new deployment defines it: with the tools of `add` after its own, without `remove`, and with
   * other `instructions` or tiers its policy gates.
   */
  deployed(change: AgentChange): AgentDefinition;
  /**
   * Closes the runtime and opens another on the same storage, with `agents` in place of the suite's, as an app does
   * after a restart or a deploy. It resolves the new runtime and the case's instance in it.
   */
  reopen(agents?: readonly AgentDefinition[]): Promise<{ runtime: MotokoRuntime; instance: MotokoInstance }>;
  /** Holds every delivery of an ask's answer from now until the next crash, which fails them. */
  holdDeliveries(): void;
  /**
   * In the recovery suite: crashes the runtime, opens another on the same storage and has it recover. It resolves the
   * new runtime and the case's instance in it.
   */
  crash(): Promise<{ runtime: MotokoRuntime; instance: MotokoInstance }>;
}

/** What a deployment changes of the case's agent. */
export interface AgentChange {
  readonly add?: readonly ToolDefinition[];
  readonly remove?: readonly string[];
  readonly instructions?: string;
  /** The tiers whose calls the agent's policy gates. */
  readonly requiresApproval?: readonly string[];
}

/**
 * An image store a case watches and breaks: what it holds, how many of the next puts and gets fail, whether a put
 * keeps nothing, as a store whose objects expired at once, and what runs as the next put or get starts, which it waits
 * for.
 */
export interface TestImageStore extends ImageStore {
  readonly objects: Map<string, Uint8Array>;
  failPuts: number;
  failGets: number;
  losePuts: boolean;
  /** Runs once, as the next put starts, which waits for it: a case's way to act while a call waits on the store. */
  beforePut?: (() => Promise<void>) | undefined;
  /** Runs once, as the next get starts, which waits for it. */
  beforeGet?: (() => Promise<void>) | undefined;
}

export function testImageStore(): TestImageStore {
  const objects = new Map<string, Uint8Array>();
  const store: TestImageStore = {
    objects,
    failPuts: 0,
    failGets: 0,
    losePuts: false,
    async put(key, bytes) {
      const before = store.beforePut;
      store.beforePut = undefined;
      await before?.();
      if (store.failPuts > 0) {
        store.failPuts -= 1;
        throw new Error("The image store is down");
      }
      if (!store.losePuts) objects.set(key, bytes.slice());
    },
    async get(key) {
      const before = store.beforeGet;
      store.beforeGet = undefined;
      await before?.();
      if (store.failGets > 0) {
        store.failGets -= 1;
        throw new Error("The image store is down");
      }
      return objects.get(key)?.slice();
    },
  };
  return store;
}

interface Asked {
  readonly question: string;
  readonly requestId: string;
  readonly replyTo: ReplyAddress;
}

interface Asking {
  readonly asked: Asked[];
  readonly cancelled: Asked[];
  onStart?: (asked: Asked) => Promise<void>;
}

/** The sub-agents of `council`: one that answers in text, and one with an `output`. */
interface Members {
  readonly researcher: AgentDefinition;
  readonly skeptic: AgentDefinition;
}

/**
 * How the case's `council`, a delegate with a `start` and a `finish`, runs, which a case changes, and the runs of both.
 * Until a case gives its own, `start` hands the question to the researcher twice, by the keys `apples` and `bananas`,
 * and to the skeptic, and `finish` joins the answers.
 */
export interface Council {
  readonly started: { readonly question: string; readonly requestId: string }[];
  readonly finished: {
    readonly question: string;
    readonly requestId: string;
    readonly answers: readonly DelegateAnswer[];
    readonly state: JsonValue;
  }[];
  start?: (question: string, members: Members) => Promise<DelegateTasks<JsonValue> | ToolResult>;
  finish?: (answers: readonly DelegateAnswer[]) => Promise<ToolResult>;
}

/** A model request's model, and the thinking level a request to a model that reasons carries. */
export interface Requested {
  readonly modelId: string;
  readonly reasoning?: string;
}

/** A run of a call, with who approved it, which is absent for a call that waited for no decision. */
interface Approval {
  readonly toolCallId: string;
  readonly approvedBy?: ApprovedBy;
}

/** The tickets the session's calls of `ticket` opened. */
const Tickets = defineState({ name: "tickets", schema: z.array(z.string()), initial: [] });

/** What the tools of a case's agent record, and what a case changes of how they run. */
interface CaseLog {
  readonly ran: string[];
  readonly approvals: Approval[];
  readonly requestIds: string[];
  readonly asking: Asking;
  readonly council: Council;
  /** Resolved by a case to let `erase` and `hold` return. */
  readonly released: PromiseWithResolvers<void>;
}

export const newLog = (): CaseLog => ({
  ran: [],
  approvals: [],
  requestIds: [],
  asking: { asked: [], cancelled: [] },
  council: { started: [], finished: [] },
  released: Promise.withResolvers<void>(),
});

export function caseAgent(
  { ran, approvals, requestIds, asking, council, released }: CaseLog,
  change: AgentChange = {},
): AgentDefinition {
  const called = ({ toolCallId, approvedBy, requestId }: ToolContext) => {
    approvals.push({ toolCallId, ...(approvedBy !== undefined && { approvedBy }) });
    requestIds.push(requestId);
  };
  const lookup = defineTool({
    name: "lookup",
    description: "Look up a note",
    label: "Look up",
    tier: "read",
    parameters: z.object({ key: z.string() }),
    async execute({ key }, context) {
      ran.push(`lookup ${key}`);
      called(context);
      return { text: key === "" ? "" : `note ${key}: apples` };
    },
  });
  const remove = defineTool({
    name: "remove",
    description: "Delete a note",
    tier: "write",
    parameters: z.object({ key: z.string() }),
    async execute({ key }, context) {
      ran.push(`remove ${key}`);
      called(context);
      return { text: `deleted ${key}` };
    },
  });
  // A write that may run again, so a crash that cuts it off runs it once more.
  const erase = defineTool({
    name: "erase",
    description: "Erase a note for good, once released",
    tier: "write",
    replay: "safe",
    parameters: z.object({ key: z.string() }),
    async execute({ key }, context) {
      ran.push(`erase ${key}`);
      called(context);
      await released.promise;
      return { text: `erased ${key}` };
    },
  });
  const wait = defineTool({
    name: "wait",
    description: "Wait until stopped",
    tier: "read",
    parameters: z.object({}),
    async execute(_args, { signal }) {
      ran.push("wait");
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("stopped");
    },
  });
  const hold = defineTool({
    name: "hold",
    description: "Wait until released",
    tier: "read",
    parameters: z.object({}),
    async execute() {
      ran.push("hold");
      await released.promise;
      return { text: "released" };
    },
  });
  const snapshot = defineTool({
    name: "snapshot",
    description: "Take a snapshot of the screen",
    tier: "read",
    parameters: z.object({}),
    async execute() {
      ran.push("snapshot");
      // SAFETY: a field of the app's beside the image's own, which the model never reads.
      return {
        text: "snapshot taken",
        images: [{ ...PIXEL, internal: "x" } as typeof PIXEL],
        details: { taken: true },
      };
    },
  });
  const report = defineTool({
    name: "report",
    description: "Report on the notes as they are",
    tier: "read",
    executionMode: "sequential",
    parameters: z.object({}),
    async execute() {
      ran.push("report");
      return { text: "reported" };
    },
  });
  const ticket = defineTool({
    name: "ticket",
    description: "Open a ticket about a session",
    tier: "read",
    parameters: z.object({ key: z.string() }),
    async execute({ key }, { state }) {
      ran.push(`ticket ${key}`);
      const open = await state.get(Tickets);
      state.update(Tickets, (keys) => [...keys, key]);
      // Details of the app's own, which name a session and an agent as a delegate's do.
      return {
        text: `ticket for ${key}, after ${open.join(" and ") || "none"}`,
        details: { sessionId: key, agent: "support", order: 42 },
      };
    },
  });
  const askedOf = (question: string, { requestId, replyTo }: DeferredContext): Asked => ({
    question,
    requestId,
    replyTo,
  });
  const ask = {
    name: "ask",
    description: "Ask a teammate; the answer comes later",
    tier: "read",
    parameters: z.object({ question: z.string() }),
    async start({ question }: { question: string }, context: DeferredContext) {
      const asked = askedOf(question, context);
      asking.asked.push(asked);
      if (question === "unreachable") throw new Error("Nobody to ask.");
      await asking.onStart?.(asked);
    },
    async cancel({ question }: { question: string }, context: DeferredContext) {
      asking.cancelled.push(askedOf(question, context));
    },
  };
  const researcher = defineAgent({
    kind: "conformance-researcher",
    instructions: "You look into the notes.",
    tools: [lookup, remove, wait],
    policy: { requiresApproval: ["write"] },
  });
  const skeptic = defineAgent({
    kind: "conformance-skeptic",
    instructions: "You doubt the notes.",
    tools: [],
    output: z.object({ doubt: z.string() }),
  });
  const tools: ToolDefinition[] = [
    lookup,
    remove,
    erase,
    wait,
    hold,
    report,
    snapshot,
    ticket,
    defineDelegate({
      name: "research",
      description: "Hand a task to the researcher",
      tier: "read",
      agent: researcher,
    }),
    defineDelegate({
      name: "council",
      description: "Ask the council",
      tier: "read",
      parameters: z.object({ question: z.string() }),
      agents: [researcher, skeptic],
      async start({ question }, { requestId }) {
        council.started.push({ question, requestId });
        if (council.start !== undefined) {
          const started = await council.start(question, { researcher, skeptic });
          return "tasks" in started ? { tasks: started.tasks, state: started.state ?? null } : started;
        }
        return {
          tasks: [
            { agent: researcher, key: "apples", task: `Apples: ${question}` },
            { agent: researcher, key: "bananas", task: `Bananas: ${question}` },
            { agent: skeptic, task: `Doubt: ${question}` },
          ],
          state: { asked: question },
        };
      },
      async finish({ question }, { answers, state }, { requestId }) {
        council.finished.push({ question, requestId, answers, state });
        if (council.finish !== undefined) return council.finish(answers);
        return {
          text: answers.map(({ key, text }) => `${key}: ${text}`).join("; "),
          details: { answers: answers.length },
        };
      },
    }),
    defineDeferredTool(ask),
    defineDeferredTool({ ...ask, name: "ask_briefly", description: "Ask a teammate for 200 ms", timeoutMs: 200 }),
  ];
  return defineAgent({
    kind: "conformance",
    instructions: change.instructions ?? "You keep notes.",
    tools: [...tools.filter((tool) => change.remove?.includes(tool.name) !== true), ...(change.add ?? [])],
    policy: { requiresApproval: change.requiresApproval ?? ["write"] },
    tiers: ["network"],
  });
}

const invoiceSchema = z.object({ vendor: z.string(), amount: z.number(), note: z.string().optional() });

export function extractorAgent(ran: string[]): AgentDefinition {
  const read = defineTool({
    name: "read_invoice",
    description: "Read the invoice",
    tier: "read",
    parameters: z.object({}),
    async execute() {
      ran.push("read_invoice");
      return { text: "Acme, 12 EUR" };
    },
  });
  return defineAgent({
    kind: "conformance-extractor",
    instructions: "You extract invoices.",
    tools: [read],
    policy: { requiresApproval: () => true },
    output: invoiceSchema,
  });
}

export const callTool = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
  fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

export type RuntimeCase = (test: Case) => Promise<void>;
