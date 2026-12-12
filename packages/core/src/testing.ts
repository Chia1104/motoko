import type { Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import * as z from "zod";

import { delegateDetailsSchema, delegateOf, foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, ReplyAddress, StreamItem } from "@chia1104/motoko-wire";

import { defineAgent } from "./agent.ts";
import type { AgentDefinition, ModelRef } from "./agent.ts";
import { SUMMARY_PROMPT, SUMMARY_SYSTEM_PROMPT, summaryText } from "./compaction.ts";
import {
  ApprovalNotPendingError,
  InstanceClosedError,
  InvalidRequestError,
  ReplyNotPendingError,
  SessionBusyError,
  SessionNotFoundError,
  SessionOwnedError,
} from "./errors.ts";
import type {
  MotokoInstance,
  MotokoRuntime,
  MotokoSession,
  DeliverReply,
  OutgoingReply,
  SubmitResult,
} from "./session.ts";
import { defineDeferredTool, defineDelegate, defineTool } from "./tool.ts";
import type { DeferredContext } from "./tool.ts";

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
}

/** Calls `use` once with a runtime made from `setup`, then closes it and cleans up whatever it holds. */
export type RuntimeConformanceProvider = (
  setup: RuntimeConformanceSetup,
  use: (runtime: MotokoRuntime) => Promise<void>,
) => Promise<void>;

const TIMEOUT_MS = 10_000;

function fail(message: string): never {
  throw new Error(message);
}

const show = (value: unknown) => JSON.stringify(value) ?? String(value);

function sameAsJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const entries = (value: object) => Object.entries(value).filter(([, item]) => item !== undefined);
  const left = entries(a);
  const right = new Map(entries(b));
  return left.length === right.size && left.every(([key, item]) => right.has(key) && sameAsJson(item, right.get(key)));
}

function assertEqual(actual: unknown, expected: unknown, what: string): void {
  if (!sameAsJson(actual, expected)) fail(`${what}: expected ${show(expected)}, got ${show(actual)}`);
}

function assertSameText(actual: readonly string[], expected: readonly string[], what: string): void {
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

const textOfMessage = (message: Message): string =>
  message.role === "system"
    ? getSystemMessageText(message)
    : typeof message.content === "string"
      ? message.content
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

async function assertRejects(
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

async function readUntil(
  session: MotokoSession,
  until: (event: MotokoEvent) => boolean,
  from?: string,
): Promise<StreamItem[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const items: StreamItem[] = [];
  try {
    for await (const item of session.events({ ...(from !== undefined && { from }), signal: controller.signal })) {
      items.push(item);
      if (until(item.event)) return items;
    }
  } finally {
    clearTimeout(timer);
  }
  return fail(`The stream ended first; read ${show(items.map((item) => item.event.type))}`);
}

const isRunEnd = (event: MotokoEvent) => event.type === "run:end";
const runEnds = (count: number) => {
  let seen = 0;
  return (event: MotokoEvent) => isRunEnd(event) && ++seen === count;
};

const replayedEvents = (items: readonly StreamItem[]) =>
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

const typesOf = (items: readonly StreamItem[]) => replayedEvents(items).map((event) => event.type);

const runEndsOf = (items: readonly StreamItem[]) => replayedEvents(items).filter(isRunEnd);

const inputsOf = (items: readonly StreamItem[]) =>
  replayedEvents(items).flatMap((event) => (event.type === "user" ? [{ text: event.text, steer: event.steer }] : []));

const eventOf = <T extends MotokoEvent["type"]>(items: readonly StreamItem[], type: T) =>
  items.map((item) => item.event).find((event): event is Extract<MotokoEvent, { type: T }> => event.type === type);

const showsChild = (event: MotokoEvent) =>
  event.type === "tool:update" && delegateDetailsSchema.safeParse(event.details).success;

function childOf(items: readonly StreamItem[], toolCallId: string): string {
  const view = foldEvents(items.map((item) => item.event));
  const call = view.items.find((item) => item.kind === "tool" && item.toolCallId === toolCallId);
  const details = call?.kind === "tool" ? delegateOf(call) : undefined;
  return details?.sessionId ?? fail(`call ${toolCallId} names no child session`);
}

interface Case {
  readonly runtime: MotokoRuntime;
  readonly instance: MotokoInstance;
  readonly agent: AgentDefinition;
  readonly ran: string[];
  script(steps: readonly FauxResponseStep[]): void;
  readonly lastMessages: string[];
  release(): void;
  readonly defaultModel: ModelRef;
  readonly asked: Asked[];
  readonly cancelled: Asked[];
  whenAsked(onStart: (asked: Asked) => Promise<void>): void;
  readonly delivered: OutgoingReply[];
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

function caseAgent(ran: string[], released: Promise<void>, asking: Asking): AgentDefinition {
  const lookup = defineTool({
    name: "lookup",
    description: "Look up a note",
    tier: "read",
    parameters: z.object({ key: z.string() }),
    async execute({ key }) {
      ran.push(`lookup ${key}`);
      return { text: key === "" ? "" : `note ${key}: apples` };
    },
  });
  const remove = defineTool({
    name: "remove",
    description: "Delete a note",
    tier: "write",
    parameters: z.object({ key: z.string() }),
    async execute({ key }) {
      ran.push(`remove ${key}`);
      return { text: `deleted ${key}` };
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
      await released;
      return { text: "released" };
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
  return defineAgent({
    kind: "conformance",
    instructions: "You keep notes.",
    tools: [
      lookup,
      remove,
      wait,
      hold,
      report,
      defineDelegate({
        name: "research",
        description: "Hand a task to the researcher",
        tier: "read",
        agent: researcher,
      }),
      defineDeferredTool(ask),
      defineDeferredTool({ ...ask, name: "ask_briefly", description: "Ask a teammate for 200 ms", timeoutMs: 200 }),
    ],
    policy: { requiresApproval: ["write"] },
  });
}

const callTool = (name: string, args: Record<string, string>, id: string): FauxResponseStep =>
  fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

type RuntimeCase = (test: Case) => Promise<void>;

const cases: Record<string, RuntimeCase> = {
  async "answers a message with run:start, user, assistant:end and run:end done"({ instance, script }) {
    script([fauxAssistantMessage("Hello there.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Hi", requestId: "m1" });
    const items = await readUntil(instance.session(id), isRunEnd);
    assertEqual(typesOf(items), ["run:start", "user", "assistant:end", "run:end"], "the run's events");
    assertEqual(eventOf(items, "user")?.text, "Hi", "the user event's text");
    assertEqual(eventOf(items, "assistant:end")?.text, "Hello there.", "the answer");
    assertEqual(eventOf(items, "run:end"), { type: "run:end", reason: "done" }, "the run's end");
  },

  async "creates one session per requestId, and lists sessions oldest first, titled by their first message"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Noted.")]);
    const first = await instance.createSession({ requestId: "create-1" });
    assertEqual(await instance.createSession({ requestId: "create-1" }), first, "a retried createSession");
    const second = await instance.createSession({ metadata: { project: "p" } });
    if (second.id === first.id) fail("two createSession calls without a requestId made one session");
    await instance.session(first.id).submit({ text: "Buy apples", requestId: "m1" });
    await readUntil(instance.session(first.id), isRunEnd);
    const listed = await instance.listSessions();
    assertEqual(
      listed.map(({ id, title, metadata }) => ({ id, title, metadata })),
      [
        { id: first.id, title: "Buy apples" },
        { id: second.id, metadata: { project: "p" } },
      ],
      "the listed sessions",
    );
  },

  async "admits one submission per requestId, so a retry starts no second run"({ instance, script }) {
    script([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const submitted = await session.submit({ text: "Hi", requestId: "m1" });
    assertEqual(await session.submit({ text: "Hi", requestId: "m1" }), submitted, "a retried submit");
    await readUntil(session, isRunEnd);
    await session.submit({ text: "Next", requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      replayedEvents(items).flatMap((event) => (event.type === "user" ? [event.text] : [])),
      ["Hi", "Next"],
      "the inputs the runs took",
    );
  },

  async "takes any string as a requestId, also one an object inherits"({ instance, script }) {
    script([fauxAssistantMessage("One."), fauxAssistantMessage("Two."), fauxAssistantMessage("Three.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const first = await session.submit({ text: "Hi", requestId: "constructor" });
    if (typeof first.submissionId !== "string") fail(`the submit returned ${show(first)}`);
    await readUntil(session, runEnds(1));
    const again = await session.continue({ requestId: "toString" });
    if (typeof again.submissionId !== "string") fail(`the continue returned ${show(again)}`);
    await readUntil(session, runEnds(2));
    const third = await session.submit({ text: "Next", requestId: "__proto__" });
    assertEqual(await session.submit({ text: "Next", requestId: "__proto__" }), third, "a retried submit");
    const items = await readUntil(session, runEnds(3));
    assertEqual(
      replayedEvents(items).flatMap((event) => (event.type === "user" ? [event.text] : [])),
      ["Hi", "Next"],
      "the inputs the runs took",
    );
    assertEqual(runEndsOf(items).length, 3, "the runs");
  },

  async "ends a call of a tool the session removed with an error, without running it"({ instance, script, ran }) {
    script([callTool("remove", { key: "a" }, "call-1"), fauxAssistantMessage("I may not delete it.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Delete a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.configure({ tools: { remove: ["remove"] } });
    await session.approve([{ toolCallId: "call-1", approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the call's end");
    assertEqual(ran, [], "what the tools ran");
    assertEqual(runEndsOf(items).at(-1)?.reason, "done", "the run's end");
  },

  async "returns a deferred call's reply as its result, and takes no wrong token and no decision for the call"({
    instance,
    script,
    lastMessages,
    asked,
  }) {
    script([callTool("ask", { question: "Why?" }, "q-1"), fauxAssistantMessage("Bob says: because.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    const waiting = await readUntil(session, (event) => event.type === "reply:wait");
    const [first] = asked;
    if (first === undefined) return fail("the call's start never ran");
    const { token } = first.replyTo;
    assertEqual(first.replyTo, { scope: instance.scope, sessionId: id, toolCallId: "q-1", token }, "the reply address");
    if (!first.requestId.includes(id)) fail(`the request ID ${first.requestId} names no session`);
    const view = foldEvents(replayedEvents(waiting));
    const call = view.items.find((item) => item.kind === "tool" && item.toolCallId === "q-1");
    if (call?.kind !== "tool" || call.status !== "awaiting_reply" || typeof call.replyBy !== "number") {
      fail(`the waiting call folded to ${show(call)}`);
    }
    await assertRejects(
      () => session.reply({ toolCallId: "q-1", token: `${token.slice(0, -1)}x`, text: "Forged." }),
      ReplyNotPendingError,
      "a reply with a wrong token",
    );
    await assertRejects(
      () => session.approve([{ toolCallId: "q-1", approved: true }]),
      ApprovalNotPendingError,
      "a decision for the call",
    );
    assertEqual(
      await session.reply({ toolCallId: "q-1", token, text: "Because." }),
      { outcome: "applied" },
      "the reply",
    );
    assertEqual(
      await session.reply({ toolCallId: "q-1", token, text: "Because, again." }),
      { outcome: "already_replied" },
      "a second reply",
    );
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
    if (!lastMessages[1]?.includes("Because.") || lastMessages[1].includes("again"))
      fail(`the model read ${show(lastMessages[1])}`);
    assertEqual(asked.length, 1, "the starts");
    assertEqual(runEndsOf(items).at(-1)?.reason, "done", "the run's end");
  },

  async "ends a deferred call with an error result for a reply that says so, or a start that throws"({
    instance,
    script,
    lastMessages,
    asked,
  }) {
    script([
      callTool("ask", { question: "Why?" }, "q-1"),
      fauxAssistantMessage("Bob is away."),
      callTool("ask", { question: "unreachable" }, "q-2"),
      fauxAssistantMessage("No one to ask."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(session, (event) => event.type === "reply:wait");
    const { token } = asked[0]!.replyTo;
    await session.reply({ toolCallId: "q-1", token, text: "Bob is away.", isError: true });
    const first = await readUntil(session, isRunEnd);
    assertEqual(
      eventOf(first, "tool:end"),
      { type: "tool:end", toolCallId: "q-1", toolName: "ask", status: "error", error: "Bob is away." },
      "the first call's end",
    );
    if (!lastMessages[1]?.includes("Bob is away.")) fail(`the model read ${show(lastMessages[1])}`);
    await session.submit({ text: "Ask anyone", requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    const second = replayedEvents(items).find((event) => event.type === "tool:end" && event.toolCallId === "q-2");
    assertEqual(
      second,
      { type: "tool:end", toolCallId: "q-2", toolName: "ask", status: "error", error: "Nobody to ask." },
      "the second call's end",
    );
    await assertRejects(
      () => session.reply({ toolCallId: "q-2", token: asked[1]!.replyTo.token, text: "Too late." }),
      ReplyNotPendingError,
      "a reply to a call that ended without one",
    );
  },

  async "ends a deferred call with an error result once its deadline passes, and takes no reply then"({
    instance,
    script,
    lastMessages,
    asked,
  }) {
    script([callTool("ask_briefly", { question: "Why?" }, "q-1"), fauxAssistantMessage("Nobody answered.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.error, "No reply came in time.", "the call's error");
    if (!lastMessages[1]?.includes("No reply came in time.")) fail(`the model read ${show(lastMessages[1])}`);
    await assertRejects(
      () => session.reply({ toolCallId: "q-1", token: asked[0]!.replyTo.token, text: "Too late." }),
      ReplyNotPendingError,
      "a reply after the deadline",
    );
  },

  async "stops a waiting deferred call with its run: cancel runs with its address, and no reply lands then"({
    instance,
    script,
    asked,
    cancelled,
  }) {
    script([callTool("ask", { question: "Why?" }, "q-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(session, (event) => event.type === "reply:wait");
    await session.abort();
    const items = await readUntil(session, isRunEnd);
    assertEqual(runEndsOf(items).at(-1)?.reason, "aborted", "the run's end");
    const call = foldEvents(replayedEvents(items)).items.find((item) => item.kind === "tool");
    assertEqual(call?.kind === "tool" && call.status, "aborted", "the call's status");
    if (cancelled.length === 0 || cancelled.some((each) => !sameAsJson(each, asked[0]))) {
      fail(`cancel got ${show(cancelled)}, where start got ${show(asked)}`);
    }
    await assertRejects(
      () => session.reply({ toolCallId: "q-1", token: asked[0]!.replyTo.token, text: "Too late." }),
      ReplyNotPendingError,
      "a reply after the abort",
    );
  },

  async "keeps a waiting deferred call past the gate once the session's rule gates its tier"({
    instance,
    script,
    asked,
  }) {
    script([callTool("ask", { question: "Why?" }, "q-1"), fauxAssistantMessage("Because.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(session, (event) => event.type === "reply:wait");
    await session.configure({ requiresApproval: { add: ["read"] } });
    await session.reply({ toolCallId: "q-1", token: asked[0]!.replyTo.token, text: "Because." });
    const items = await readUntil(session, isRunEnd);
    if (typesOf(items).includes("approval:request")) fail(`the call was gated again; read ${show(typesOf(items))}`);
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
  },

  async "takes a reply that comes while the deferred call's start still runs"({
    instance,
    script,
    lastMessages,
    asked,
    whenAsked,
  }) {
    script([callTool("ask", { question: "Why?" }, "q-1"), fauxAssistantMessage("Done.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    let replied: unknown;
    whenAsked(async ({ replyTo }) => {
      replied = await session.reply({ toolCallId: replyTo.toolCallId, token: replyTo.token, text: "Right away." });
    });
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(replied, { outcome: "applied" }, "the reply");
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
    if (!lastMessages[1]?.includes("Right away.")) fail(`the model read ${show(lastMessages[1])}`);
    assertEqual(asked.length, 1, "the starts");
  },

  async "runs a tool call and hands its result to the model"({ instance, script, ran, lastMessages }) {
    script([callTool("lookup", { key: "a" }, "call-1"), fauxAssistantMessage("Apples.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "What is a?", requestId: "m1" });
    const items = await readUntil(instance.session(id), isRunEnd);
    assertEqual(
      typesOf(items),
      ["run:start", "user", "assistant:end", "tool:start", "tool:end", "assistant:end", "run:end"],
      "the run's events",
    );
    assertEqual(eventOf(items, "tool:start")?.args, { key: "a" }, "the call's arguments");
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
    assertEqual(ran, ["lookup a"], "what the tools ran");
    if (!lastMessages.at(-1)?.includes("note a: apples"))
      fail(`the model never read the result; it read ${show(lastMessages)}`);
  },

  async "parks a gated call until it is approved, then runs it once"({ instance, script, ran }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    const asked = await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(
      eventOf(asked, "approval:request"),
      { type: "approval:request", toolCallId: "rm-1", toolName: "remove", tier: "write", args: { key: "a" } },
      "the question",
    );
    assertEqual(ran, [], "what ran before the decision");
    assertEqual(
      await session.approve([{ toolCallId: "rm-1", approved: true }]),
      [{ toolCallId: "rm-1", outcome: "applied" }],
      "the decision",
    );
    assertEqual(
      await session.approve([{ toolCallId: "rm-1", approved: false }]),
      [{ toolCallId: "rm-1", outcome: "already_decided" }],
      "a second decision",
    );
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "approval:resolved")?.approved, true, "the resolved question");
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(ran, ["remove a"], "what the tools ran");
  },

  async "runs a round with a sequential call in call order, so no call passes one that waits for a decision"({
    instance,
    script,
    ran,
  }) {
    script([
      fauxAssistantMessage(
        [fauxToolCall("remove", { key: "a" }, { id: "rm-1" }), fauxToolCall("report", {}, { id: "rp-1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Removed, then reported."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a, then report", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(ran, [], "what ran before the decision");
    await session.approve([{ toolCallId: "rm-1", approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(ran, ["remove a", "report"], "what the tools ran");
  },

  async "keeps a round's call order after a configure takes away the sequential tool that set it"({
    instance,
    script,
    ran,
  }) {
    script([
      fauxAssistantMessage(
        [
          fauxToolCall("report", {}, { id: "rp-1" }),
          fauxToolCall("remove", { key: "a" }, { id: "rm-1" }),
          fauxToolCall("lookup", { key: "a" }, { id: "lk-1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Reported, removed, looked up."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Report, remove a, look it up", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(ran, ["report"], "what ran before the decision");
    await session.configure({ tools: { remove: ["report"] } });
    await session.approve([{ toolCallId: "rm-1", approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(ran, ["report", "remove a", "lookup a"], "what the tools ran");
  },

  async "keeps a declined call from running and hands the model the operator's comment"({
    instance,
    script,
    ran,
    lastMessages,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Kept it.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.approve([{ toolCallId: "rm-1", approved: false, comment: "Keep the apples." }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      eventOf(items, "approval:resolved"),
      { type: "approval:resolved", toolCallId: "rm-1", approved: false, comment: "Keep the apples." },
      "the resolved question",
    );
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(ran, [], "what the tools ran");
    if (!lastMessages.at(-1)?.includes("Keep the apples."))
      fail(`the model never read the comment; it read ${show(lastMessages)}`);
  },

  async "refuses a batch with a call that is not waiting with ApprovalNotPendingError, and decides none of it"({
    instance,
    script,
    ran,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await assertRejects(
      () =>
        session.approve([
          { toolCallId: "rm-1", approved: false },
          { toolCallId: "no-such-call", approved: true },
        ]),
      ApprovalNotPendingError,
      "a batch with a call that is not waiting",
    );
    assertEqual(
      await session.approve([{ toolCallId: "rm-1", approved: true }]),
      [{ toolCallId: "rm-1", outcome: "applied" }],
      "the call the refused batch left waiting",
    );
    await readUntil(session, isRunEnd);
    assertEqual(ran, ["remove a"], "what the tools ran");
  },

  async "refuses an input with whenBusy reject during a run, withdraws a queued one, and abort ends the run"({
    instance,
    script,
    ran,
  }) {
    script([callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Wait", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await assertRejects(
      () => session.submit({ text: "Now", requestId: "m2", whenBusy: "reject" }),
      SessionBusyError,
      "an input with whenBusy reject",
    );
    const queued = await session.submit({ text: "Later", requestId: "m3" });
    assertEqual(await session.withdraw(queued.submissionId), { outcome: "withdrawn" }, "the withdrawn input");
    await session.abort();
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "run:end")?.reason, "aborted", "the run's end");
    assertEqual(
      replayedEvents(items).flatMap((event) => (event.type === "user" ? [event.text] : [])),
      ["Wait"],
      "the inputs a run took",
    );
    assertEqual(ran, ["wait"], "what the tools ran");
  },

  async "waits for a submission to settle with its run's answer, and gives the answer again once settled"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Hello there.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
    const outcome = await session.wait(submissionId);
    assertEqual(outcome, { status: "answered", text: "Hello there." }, "the outcome");
    assertEqual(await session.wait(submissionId), outcome, "the outcome once settled");
  },

  async "settles the input of a failed run as unanswered, with the reason, code and error of its run:end"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("", { stopReason: "error", errorMessage: "The request was refused" })]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
    assertEqual(
      await session.wait(submissionId),
      { status: "unanswered", reason: "error", code: "model_error", error: "The request was refused" },
      "the outcome",
    );
  },

  async "settles an aborted run's input as aborted, and inputs withdrawn or dropped before a run took them as withdrawn"({
    instance,
    script,
  }) {
    script([callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const first = await session.submit({ text: "Wait", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const withdrawn = await session.submit({ text: "Not now", requestId: "m2" });
    await session.withdraw(withdrawn.submissionId);
    const dropped = await session.submit({ text: "Later", requestId: "m3" });
    await session.abort();
    assertEqual(
      await session.wait(first.submissionId),
      { status: "unanswered", reason: "aborted", code: "aborted" },
      "the aborted run's input",
    );
    const never = { status: "unanswered", reason: "withdrawn" };
    assertEqual(await session.wait(withdrawn.submissionId), never, "the withdrawn input");
    assertEqual(await session.wait(dropped.submissionId), never, "the input dropped with the run");
  },

  async "settles a continue with the answer of the run it starts"({ instance, script }) {
    script([callTool("lookup", { key: "a" }, "call-1"), fauxAssistantMessage("Apples.")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "What is a?", requestId: "m1" });
    assertEqual(
      await session.wait(submissionId),
      { status: "unanswered", reason: "error", code: "turn_limit", error: "1 turn" },
      "the input's outcome",
    );
    const continued = await session.continue({ requestId: "c1" });
    assertEqual(
      await session.wait(continued.submissionId),
      { status: "answered", text: "Apples." },
      "the continue's outcome",
    );
  },

  async "ends a wait at its signal with the signal's reason, and the input goes on"({ instance, script, release }) {
    script([callTool("hold", {}, "hold-1"), fauxAssistantMessage("Released.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Hold on", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const controller = new AbortController();
    const waiting = session.wait(submissionId, { signal: controller.signal });
    const reason = new Error("No longer needed");
    controller.abort(reason);
    const ended = await waiting.then(
      (outcome) => outcome,
      (error: unknown) => error,
    );
    if (ended !== reason) fail(`the ended wait settled with ${show(ended)}`);
    release();
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Released." }, "the outcome");
  },

  async "rejects a wait with SessionNotFoundError once its session is deleted"({ instance, script }) {
    script([callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Wait", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const waiting = assertRejects(
      () => session.wait(submissionId),
      SessionNotFoundError,
      "the wait on the deleted session",
    );
    await session.delete();
    await waiting;
  },

  async "rejects a wait with InstanceClosedError once the runtime closes, and one that starts after"({
    runtime,
    instance,
    script,
  }) {
    script([callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Wait", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const waiting = assertRejects(
      () => session.wait(submissionId),
      InstanceClosedError,
      "the wait when the runtime closed",
    );
    await runtime.close();
    await waiting;
    await assertRejects(() => session.wait(submissionId), InstanceClosedError, "a wait after the runtime closed");
  },

  async "refuses to wait for a submission of another session or none with InvalidRequestError"({ instance, script }) {
    script([fauxAssistantMessage("Hello there.")]);
    const first = instance.session((await instance.createSession()).id);
    const { submissionId } = await first.submit({ text: "Hi", requestId: "m1" });
    const other = instance.session((await instance.createSession()).id);
    await assertRejects(() => other.wait(submissionId), InvalidRequestError, "a submission of another session");
    await assertRejects(() => other.wait("no-such-submission"), InvalidRequestError, "a submission of none");
    assertEqual(await first.wait(submissionId), { status: "answered", text: "Hello there." }, "the outcome");
  },

  async "resumes from any cursor of its stream without replaying it, into the view a reader there all along folds"({
    instance,
    script,
  }) {
    script([callTool("lookup", { key: "a" }, "call-1"), fauxAssistantMessage("Apples.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is a?", requestId: "m1" });
    const live = await readUntil(session, isRunEnd);
    const view = foldEvents(live.map((item) => item.event));
    const inputIndex = live.findIndex((item) => item.event.type === "user");
    for (const [index, { cursor, event }] of live.slice(0, -1).entries()) {
      const back = await readUntil(session, isRunEnd, cursor);
      if (index >= inputIndex && back.some((item) => item.event.type === "user")) {
        fail(`resuming after ${event.type} sent the input again`);
      }
      assertEqual(
        foldEvents([...live.slice(0, index + 1), ...back].map((item) => item.event)),
        view,
        `the view resumed after ${event.type}`,
      );
    }
  },

  async "ends a run at maxTurns as turn_limit, which continue carries on from its results, and ends a continue after an answer as nothing_to_answer"({
    instance,
    script,
    lastMessages,
  }) {
    script([callTool("lookup", { key: "a" }, "call-1"), fauxAssistantMessage("Apples.")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "What is a?", requestId: "m1" });
    await readUntil(session, runEnds(1));
    await session.continue({ requestId: "c1" });
    await readUntil(session, runEnds(2));
    await session.continue({ requestId: "c2" });
    const items = await readUntil(session, runEnds(3));
    assertEqual(
      runEndsOf(items),
      [
        { type: "run:end", reason: "error", code: "turn_limit", error: "1 turn" },
        { type: "run:end", reason: "done" },
        { type: "run:end", reason: "error", code: "nothing_to_answer" },
      ],
      "the runs' ends",
    );
    assertEqual(typesOf(items).filter((type) => type === "run:start").length, 3, "the runs started");
    assertEqual(lastMessages.length, 2, "the model requests");
    if (!lastMessages[1]?.includes("note a: apples"))
      fail(`the continued run did not read the result; it read ${show(lastMessages)}`);
  },

  async "delivers an ask's answer to the call that asked once the run it starts ends, as an untitled submission"({
    runtime,
    agent,
    instance,
    script,
    lastMessages,
    whenAsked,
    delivered,
  }) {
    script([
      callTool("ask", { question: "Why?" }, "q-1"),
      fauxAssistantMessage("Because."),
      fauxAssistantMessage("Bob says: because."),
    ]);
    const bob = runtime.get(agent, crypto.randomUUID());
    const asked = bob.session((await bob.createSession()).id);
    const submitted: SubmitResult[] = [];
    whenAsked(async ({ question, requestId, replyTo }) => {
      submitted.push(await asked.submit({ text: question, requestId, replyTo }));
    });
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the asking call's end");
    if (!lastMessages[2]?.includes("Because."))
      fail(`the asking call did not return the answer; the model read ${show(lastMessages)}`);
    assertEqual(
      delivered.map(({ text, isError }) => ({ text, isError })),
      [{ text: "Because.", isError: false }],
      "the deliveries",
    );
    assertEqual(
      submitted.map((result) => Object.keys(result)),
      [["submissionId"]],
      "the ask's submission",
    );
    assertEqual(runEndsOf(await readUntil(asked, isRunEnd))[0]?.reason, "done", "the asked run's end");
  },

  async "returns the first submission for an ask submitted again, and delivers its answer once"({
    runtime,
    agent,
    instance,
    script,
    whenAsked,
    delivered,
  }) {
    script([
      callTool("ask", { question: "Why?" }, "q-1"),
      fauxAssistantMessage("Because."),
      fauxAssistantMessage("Bob says: because."),
    ]);
    const bob = runtime.get(agent, crypto.randomUUID());
    const asked = bob.session((await bob.createSession()).id);
    const submitted: SubmitResult[] = [];
    whenAsked(async ({ question, requestId, replyTo }) => {
      submitted.push(await asked.submit({ text: question, requestId, replyTo }));
      submitted.push(await asked.submit({ text: question, requestId, replyTo }));
    });
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual(submitted[1], submitted[0], "the second submission");
    assertEqual(runEndsOf(await readUntil(asked, isRunEnd)).length, 1, "the asked runs");
    assertEqual(delivered.length, 1, "the deliveries");
  },

  async "delivers an error to an ask whose input an abort drops before its run"({
    runtime,
    agent,
    instance,
    script,
    whenAsked,
    delivered,
  }) {
    script([
      callTool("wait", {}, "w-1"),
      callTool("ask", { question: "Why?" }, "q-1"),
      fauxAssistantMessage("Bob did not answer."),
    ]);
    const bob = runtime.get(agent, crypto.randomUUID());
    const asked = bob.session((await bob.createSession()).id);
    await asked.submit({ text: "Wait", requestId: "b1" });
    await readUntil(asked, (event) => event.type === "tool:start");
    whenAsked(async ({ question, requestId, replyTo }) => {
      await asked.submit({ text: question, requestId, replyTo });
    });
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(session, (event) => event.type === "reply:wait");
    await asked.abort();
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the asking call's end");
    assertEqual(
      delivered.map(({ isError }) => isError),
      [true],
      "the deliveries",
    );
    assertEqual(
      runEndsOf(await readUntil(asked, isRunEnd)).map((end) => end.reason),
      ["aborted"],
      "the asked runs' ends",
    );
  },

  async "refuses an ask that steers, rejects or takes metadata, and refuses to withdraw one"({ instance, script }) {
    script([fauxAssistantMessage("Hello.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const replyTo = { scope: instance.scope, sessionId: "1", toolCallId: "q-1", token: "t" };
    for (const refused of [{ whenBusy: "steer" as const }, { whenBusy: "reject" as const }, { metadata: { a: 1 } }]) {
      await assertRejects(
        () => session.submit({ text: "Hi", requestId: "m1", replyTo, ...refused }),
        InvalidRequestError,
        `an ask with ${show(refused)}`,
      );
    }
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1", replyTo });
    await assertRejects(() => session.withdraw(submissionId), InvalidRequestError, "the ask's withdrawal");
    assertEqual(runEndsOf(await readUntil(session, isRunEnd))[0]?.reason, "done", "the asked run's end");
  },

  async "runs a delegate's sub-agent in a child session only its call drives, and returns the sub-agent's answer"({
    runtime,
    instance,
    script,
    lastMessages,
  }) {
    script([
      callTool("research", { task: "Find the note on a" }, "d-1"),
      fauxAssistantMessage("Note a says apples."),
      fauxAssistantMessage("The note says apples."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Research a", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the delegate's call");
    assertEqual(runEndsOf(items).at(-1)?.reason, "done", "the run's end");
    if (!lastMessages[2]?.includes("Note a says apples."))
      fail(`the call did not return the answer; the model read ${show(lastMessages)}`);
    const child = instance.session(childOf(items, "d-1"));
    await assertRejects(
      async () => runtime.get("conformance-researcher", "x"),
      TypeError,
      "an instance of the sub-agent",
    );
    const childItems = await readUntil(child, isRunEnd);
    assertEqual(inputsOf(childItems), [{ text: "Find the note on a", steer: undefined }], "the child's input");
    assertEqual((await child.settings()).tools, ["lookup", "remove", "wait"], "the child's tools");
    assertEqual(
      (await instance.listSessions()).map((info) => info.id),
      [id],
      "the instance's sessions",
    );
    const owned: [string, () => Promise<unknown>][] = [
      ["submit", () => child.submit({ text: "Hi", requestId: "c1" })],
      ["continue", () => child.continue({ requestId: "c2" })],
      ["withdraw", () => child.withdraw("1")],
      ["configure", () => child.configure({ maxTurns: 2 })],
      ["compact", () => child.compact()],
      ["rename", () => child.rename("Notes")],
      ["delete", () => child.delete()],
    ];
    for (const [what, operation] of owned) await assertRejects(operation, SessionOwnedError, `the child's ${what}`);
    await session.delete();
    await assertRejects(
      () => child.settings(),
      SessionNotFoundError,
      "the child's settings once its parent is deleted",
    );
  },

  async "aborts a delegate's child session with its parent's run"({ instance, script }) {
    script([callTool("research", { task: "Wait" }, "d-1"), callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Research", requestId: "m1" });
    const child = instance.session(childOf(await readUntil(session, showsChild), "d-1"));
    await readUntil(child, (event) => event.type === "tool:start");
    await session.abort();
    assertEqual(runEndsOf(await readUntil(session, isRunEnd))[0]?.reason, "aborted", "the parent's run's end");
    assertEqual(runEndsOf(await readUntil(child, isRunEnd))[0]?.reason, "aborted", "the child's run's end");
  },

  async "waits in the child session for a call its sub-agent gates, which the child's approve decides, and never gates the delegate's call once it started"({
    instance,
    script,
    ran,
  }) {
    script([
      callTool("research", { task: "Remove a" }, "d-1"),
      callTool("remove", { key: "a" }, "r-1"),
      fauxAssistantMessage("Removed a."),
      fauxAssistantMessage("Done."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Research", requestId: "m1" });
    const child = instance.session(childOf(await readUntil(session, showsChild), "d-1"));
    await readUntil(child, (event) => event.type === "approval:request");
    await session.configure({ requiresApproval: { add: ["read"] } });
    await assertRejects(
      () => session.approve([{ toolCallId: "r-1", approved: true }]),
      ApprovalNotPendingError,
      "the parent's decision for the child's call",
    );
    assertEqual(
      await child.approve([{ toolCallId: "r-1", approved: true }]),
      [{ toolCallId: "r-1", outcome: "applied" }],
      "the child's decision",
    );
    assertEqual(runEndsOf(await readUntil(session, isRunEnd))[0]?.reason, "done", "the parent's run's end");
    assertEqual(ran, ["remove a"], "what the tools ran");
  },

  async "joins a steer to the run going on after its tool round, and starts the next run at a queued input once it answers"({
    instance,
    script,
    lastMessages,
    release,
  }) {
    script([callTool("hold", {}, "hold-1"), fauxAssistantMessage("The other way."), fauxAssistantMessage("Noted.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Do it", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({ text: "And note it", requestId: "m2" });
    await session.submit({ text: "No, the other way", requestId: "m3", whenBusy: "steer" });
    release();
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      inputsOf(items),
      [
        { text: "Do it", steer: undefined },
        { text: "No, the other way", steer: true },
        { text: "And note it", steer: undefined },
      ],
      "the inputs the runs took",
    );
    assertEqual(
      runEndsOf(items).map((event) => event.reason),
      ["done", "done"],
      "the runs' ends",
    );
    assertEqual(lastMessages.length, 3, "the model requests");
    if (!lastMessages[1]?.includes("No, the other way"))
      fail(`the first run never read the steer; it read ${show(lastMessages)}`);
    if (!lastMessages[2]?.includes("And note it"))
      fail(`the second run never read its input; it read ${show(lastMessages)}`);
  },

  async "joins one waiting steer after each tool round, each before a model request of its own"({
    instance,
    script,
    lastMessages,
    release,
  }) {
    script([
      callTool("hold", {}, "hold-1"),
      callTool("lookup", { key: "a" }, "lookup-1"),
      fauxAssistantMessage("Both ways."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Do it", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({ text: "Go left", requestId: "m2", whenBusy: "steer" });
    await session.submit({ text: "Then right", requestId: "m3", whenBusy: "steer" });
    release();
    const items = await readUntil(session, runEnds(1));
    assertEqual(
      inputsOf(items),
      [
        { text: "Do it", steer: undefined },
        { text: "Go left", steer: true },
        { text: "Then right", steer: true },
      ],
      "the inputs the run took",
    );
    assertEqual(lastMessages.length, 3, "the model requests");
    if (!lastMessages[1]?.includes("Go left"))
      fail(`the second request did not end at the first steer; it read ${show(lastMessages)}`);
    if (!lastMessages[2]?.includes("Then right"))
      fail(`the third request did not end at the second steer; it read ${show(lastMessages)}`);
  },

  async "keeps the inputs a failed run left waiting, until a continue whose run starts at them"({
    instance,
    script,
    lastMessages,
    release,
  }) {
    script([callTool("hold", {}, "hold-1"), fauxAssistantMessage("Noted.")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Go", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const waiting = await session.submit({ text: "And note it", requestId: "m2" });
    release();
    const first = await readUntil(session, runEnds(1));
    assertEqual(runEndsOf(first).at(-1)?.code, "turn_limit", "the first run's end");
    assertEqual(
      foldEvents(first.map((item) => item.event)).queued?.map((input) => input.text),
      ["And note it"],
      "the inputs left waiting",
    );
    const continued = await session.continue({ requestId: "c1" });
    const items = await readUntil(session, runEnds(2));
    const second = items.slice(items.findLastIndex((item) => item.event.type === "run:start"));
    assertEqual(typesOf(second), ["run:start", "user", "assistant:end", "run:end"], "the continued run's events");
    assertEqual(inputsOf(second), [{ text: "And note it", steer: undefined }], "the input it started at");
    const answered = { status: "answered", text: "Noted." };
    assertEqual(await session.wait(continued.submissionId), answered, "the continue's outcome");
    assertEqual(await session.wait(waiting.submissionId), answered, "the outcome of the input it took");
    if (!lastMessages[1]?.includes("And note it"))
      fail(`the continued run never read the input; it read ${show(lastMessages)}`);
  },

  async "configures what a session runs with, and null puts back the defaults"({ instance, agent, defaultModel }) {
    const { id } = await instance.createSession({ maxTurns: 3, tools: ["lookup"], metadata: { project: "p" } });
    const session = instance.session(id);
    const before = await session.settings();
    assertEqual(
      { model: before.model, maxTurns: before.maxTurns, tools: before.tools, metadata: before.metadata },
      { model: defaultModel, maxTurns: 3, tools: ["lookup"], metadata: { project: "p" } },
      "the settings it was created with",
    );
    await session.configure({ maxTurns: null, tools: null, metadata: null });
    const after = await session.settings();
    assertEqual(
      { maxTurns: after.maxTurns, tools: after.tools, metadata: after.metadata },
      { tools: agent.tools.map((tool) => tool.name) },
      "the settings after null",
    );
  },

  async "renames a session, and null puts back its first message as the title"({ instance, script }) {
    script([fauxAssistantMessage("Noted.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Buy apples", requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual((await session.rename("Groceries")).title, "Groceries", "the renamed session");
    assertEqual(
      (await instance.listSessions()).map((info) => info.title),
      ["Groceries"],
      "the listed title",
    );
    assertEqual((await session.rename(null)).title, "Buy apples", "the title after null");
  },

  async "deletes a session, so it leaves the list and its calls reject with SessionNotFoundError"({ instance }) {
    const kept = await instance.createSession();
    const doomed = await instance.createSession();
    await instance.session(doomed.id).delete();
    assertEqual(
      (await instance.listSessions()).map((info) => info.id),
      [kept.id],
      "the sessions listed after the delete",
    );
    await assertRejects(
      () => instance.session(doomed.id).submit({ text: "Hi", requestId: "m1" }),
      SessionNotFoundError,
      "a submit to the deleted session",
    );
    await assertRejects(() => instance.session(doomed.id).settings(), SessionNotFoundError, "its settings");
  },

  async "rejects calls on a session the instance does not hold with SessionNotFoundError"({ instance }) {
    await assertRejects(
      () => instance.session("999").submit({ text: "Hi", requestId: "m1" }),
      SessionNotFoundError,
      "a submit",
    );
    await assertRejects(() => instance.session("999").abort(), SessionNotFoundError, "an abort");
    await assertRejects(
      () => instance.session("999").approve([{ toolCallId: "x", approved: true }]),
      SessionNotFoundError,
      "a decision",
    );
  },

  async "compacts older messages into a summary that the model then reads in their place, as pi-durable does"({
    instance,
    script,
  }) {
    let summarized: readonly Message[] = [];
    let read: readonly Message[] = [];
    script([
      callTool("lookup", { key: "" }, "l-1"),
      fauxAssistantMessage("Noted the first."),
      fauxAssistantMessage("Noted the second."),
      (context) => {
        summarized = context.messages;
        return fauxAssistantMessage("SUMMARY: the first note was about apples.");
      },
      (context) => {
        read = context.messages;
        return fauxAssistantMessage("Apples.");
      },
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
    await readUntil(session, runEnds(1));
    await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
    await readUntil(session, runEnds(2));
    await session.compact({ instructions: "Keep the fruit." });
    const items = await readUntil(session, (event) => event.type === "session:compacted");
    const start = eventOf(items, "compaction:start");
    if (start !== undefined)
      assertEqual(start, { type: "compaction:start", reason: "manual" }, "the compaction's start");
    const end = eventOf(items, "compaction:end");
    if (end !== undefined) assertEqual(end, { type: "compaction:end" }, "the compaction's end");
    const compacted = eventOf(items, "session:compacted");
    assertEqual(compacted?.summary, "SUMMARY: the first note was about apples.", "the summary");
    const transcript = [
      `[User]: ${long("FIRST-NOTE")}`,
      `[Assistant tool calls]: lookup(key="")`,
      "[Assistant]: Noted the first.",
    ].join("\n\n");
    assertSameText(
      summarized.map(textOfMessage),
      [
        SUMMARY_SYSTEM_PROMPT,
        `<conversation>\n${transcript}\n</conversation>\n\n${SUMMARY_PROMPT}\n\nAdditional focus: Keep the fruit.`,
      ],
      "the summary request",
    );
    await session.submit({ text: "Which fruit?", requestId: "m3" });
    await readUntil(session, runEnds(3));
    const texts = read.map(textOfMessage);
    const summary = texts.indexOf(summaryText("SUMMARY: the first note was about apples."));
    const second = texts.findIndex((text) => text.includes("SECOND-NOTE"));
    if (summary === -1 || second < summary || texts.some((text) => text.includes("FIRST-NOTE"))) {
      fail(
        `the model should read the summary, then the second note, and not the first; it read ${show(texts.map((text) => text.slice(0, 60)))}`,
      );
    }
  },

  async "asks for no summary when nothing is old enough to summarize"({ instance, script, lastMessages }) {
    script([fauxAssistantMessage("Hello there."), fauxAssistantMessage("Still here.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Hi", requestId: "m1" });
    await readUntil(session, runEnds(1));
    await session.compact();
    await session.submit({ text: "Still there?", requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    if (typesOf(items).includes("session:compacted")) fail(`a summary was placed; read ${show(typesOf(items))}`);
    assertEqual(lastMessages.length, 2, "the model requests");
    if (!lastMessages[1]?.includes("Still there?")) fail(`the second request was ${show(lastMessages[1])}`);
  },

  async "ends a failed compaction with its error, and the model reads the messages as they were"({
    instance,
    script,
    lastMessages,
  }) {
    script([
      fauxAssistantMessage("Noted the first."),
      fauxAssistantMessage("Noted the second."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "The summary was refused" }),
      fauxAssistantMessage("Apples."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" });
    await readUntil(session, runEnds(1));
    await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" });
    await readUntil(session, runEnds(2));
    await session.compact();
    const items = await readUntil(session, (event) => event.type === "compaction:end");
    const end = eventOf(items, "compaction:end");
    if (end?.error?.includes("The summary was refused") !== true) fail(`the compaction ended with ${show(end)}`);
    if (typesOf(items).includes("session:compacted")) fail("a failed compaction placed a summary");
    await session.submit({ text: "Which fruit?", requestId: "m3" });
    await readUntil(session, runEnds(3));
    assertEqual(lastMessages.length, 4, "the model requests");
    const view = foldEvents(replayedEvents(await readUntil(session, runEnds(3))));
    if (view.items.some((item) => item.kind === "compaction")) fail("the view shows a summary");
  },
};

const KEEP_RECENT_TOKENS = 20_000;
const LONG_MESSAGE_TOKENS = KEEP_RECENT_TOKENS + 3_000;
const CHARS_PER_TOKEN = 3.5;
const FILLER = "apples and pears ";

const long = (marker: string) =>
  `${marker} ${FILLER.repeat(Math.ceil((LONG_MESSAGE_TOKENS * CHARS_PER_TOKEN) / FILLER.length))}`;

const refusedForGood = (error: unknown) =>
  error instanceof ReplyNotPendingError || error instanceof SessionNotFoundError;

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
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const asking: Asking = { asked: [], cancelled: [] };
        const agent = caseAgent(ran, released, asking);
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
        await withRuntime({ agents: [agent], models, defaultModel, deliverReply }, async (runtime) => {
          current = runtime;
          const instance = runtime.get(agent, crypto.randomUUID());
          await run({
            runtime,
            instance,
            agent,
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
          });
        });
      });
    }
  });
}
