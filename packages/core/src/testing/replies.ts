import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

import { foldEvents } from "@chia1104/motoko-wire";

import { ApprovalNotPendingError, InvalidRequestError, ReplyNotPendingError } from "../errors.ts";
import { DROPPED_ASK_ANSWER } from "../replies.ts";
import type { SubmitResult } from "../session.ts";

import {
  fail,
  show,
  sameAsJson,
  assertEqual,
  assertRejects,
  readUntil,
  callId,
  isRunEnd,
  runEnds,
  replayedEvents,
  typesOf,
  runEndsOf,
  eventOf,
  callTool,
  shownErrors,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

/** Deferred tools and asks: the replies that end a call, and the answers that reach an asker. */
export const repliesCases: Record<string, RuntimeCase> = {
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
    const toolCallId = await callId(session, "q-1");
    assertEqual(first.replyTo, { scope: instance.scope, sessionId: id, toolCallId, token }, "the reply address");
    if (!first.requestId.includes(id)) fail(`the request ID ${first.requestId} names no session`);
    const view = foldEvents(replayedEvents(waiting));
    const call = view.items.find((item) => item.kind === "tool" && item.toolCallId === toolCallId);
    if (call?.kind !== "tool" || call.status !== "awaiting_reply" || typeof call.replyBy !== "number") {
      fail(`the waiting call folded to ${show(call)}`);
    }
    await assertRejects(
      () => session.reply({ toolCallId, token: `${token.slice(0, -1)}x`, text: "Forged." }),
      ReplyNotPendingError,
      "a reply with a wrong token",
    );
    await assertRejects(
      () => session.approve([{ toolCallId, approved: true }]),
      ApprovalNotPendingError,
      "a decision for the call",
    );
    assertEqual(await session.reply({ toolCallId, token, text: "Because." }), { outcome: "applied" }, "the reply");
    assertEqual(
      await session.reply({ toolCallId, token, text: "Because, again." }),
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
    const { toolCallId, token } = asked[0]!.replyTo;
    await session.reply({ toolCallId, token, text: "Bob is away.", isError: true });
    const first = await readUntil(session, isRunEnd);
    assertEqual(
      eventOf(first, "tool:end"),
      { type: "tool:end", toolCallId, toolName: "ask", status: "error", error: "Bob is away." },
      "the first call's end",
    );
    if (!lastMessages[1]?.includes("Bob is away.")) fail(`the model read ${show(lastMessages[1])}`);
    await session.submit({ text: "Ask anyone", requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    const second = asked[1]!.replyTo;
    assertEqual(
      replayedEvents(items).findLast((event) => event.type === "tool:end"),
      { type: "tool:end", toolCallId: second.toolCallId, toolName: "ask", status: "error", error: "Nobody to ask." },
      "the second call's end",
    );
    await assertRejects(
      () => session.reply({ toolCallId: second.toolCallId, token: second.token, text: "Too late." }),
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
    assertEqual(shownErrors(items), ["No reply came in time."], "what a client reads of the call's error");
    if (!lastMessages[1]?.includes("No reply came in time.")) fail(`the model read ${show(lastMessages[1])}`);
    const { toolCallId, token } = asked[0]!.replyTo;
    await assertRejects(
      () => session.reply({ toolCallId, token, text: "Too late." }),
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
    const { toolCallId, token } = asked[0]!.replyTo;
    await assertRejects(
      () => session.reply({ toolCallId, token, text: "Too late." }),
      ReplyNotPendingError,
      "a reply after the abort",
    );
  },

  async "gives a later round's deferred call that the model gave an earlier call's id its own request ID"({
    instance,
    script,
    asked,
    cancelled,
  }) {
    script([
      callTool("ask", { question: "Why?" }, "same"),
      fauxAssistantMessage("Because."),
      callTool("ask", { question: "Since when?" }, "same"),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(session, (event) => event.type === "reply:wait");
    const { toolCallId, token } = asked[0]!.replyTo;
    await session.reply({ toolCallId, token, text: "Because." });
    const ended = await readUntil(session, isRunEnd);
    await session.submit({ text: "Ask Bob since when", requestId: "m2" });
    await readUntil(session, (event) => event.type === "reply:wait", ended.at(-1)!.cursor);
    const [first, second] = asked;
    if (first === undefined || second === undefined) return fail(`start got ${show(asked)}`);
    if (first.requestId === second.requestId) fail(`both calls got the request ID ${first.requestId}`);
    await session.abort();
    await readUntil(session, runEnds(2));
    if (cancelled.length === 0 || cancelled.some((each) => !sameAsJson(each, second))) {
      fail(`cancel got ${show(cancelled)}, where the second start got ${show(second)}`);
    }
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
    const { toolCallId, token } = asked[0]!.replyTo;
    await session.reply({ toolCallId, token, text: "Because." });
    const items = await readUntil(session, isRunEnd);
    if (typesOf(items).includes("approval:request")) fail(`the call was gated again; read ${show(typesOf(items))}`);
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
  },

  async "ends a replied deferred call whose tool the session lost with an error result, and never cancels it"({
    instance,
    script,
    asked,
    cancelled,
  }) {
    script([callTool("ask", { question: "Why?" }, "q-1"), fauxAssistantMessage("Nobody to ask.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(session, (event) => event.type === "reply:wait");
    await session.configure({ tools: { remove: ["ask"] } });
    const { toolCallId, token } = asked[0]!.replyTo;
    await session.reply({ toolCallId, token, text: "Because." });
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the call's end");
    assertEqual(cancelled, [], "what cancel got");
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
    assertEqual(await asked.abort(), { withdrawn: [] }, "what the abort hands back, with only an ask waiting");
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the asking call's end");
    assertEqual(
      delivered.map(({ text, isError }) => ({ text, isError })),
      [DROPPED_ASK_ANSWER],
      "the deliveries",
    );
    assertEqual(
      runEndsOf(await readUntil(asked, isRunEnd)).map((end) => end.reason),
      ["aborted"],
      "the asked runs' ends",
    );
  },

  async "refuses an ask that steers, rejects or takes metadata, details or requiresApproval, and refuses to withdraw one"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Hello.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const replyTo = { scope: instance.scope, sessionId: "1", toolCallId: "q-1", token: "t" };
    const asks = [
      { whenBusy: "steer" as const },
      { whenBusy: "reject" as const },
      { metadata: { a: 1 } },
      { details: { a: 1 } },
      { requiresApproval: { add: ["read"] } },
    ];
    for (const refused of asks) {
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
};
