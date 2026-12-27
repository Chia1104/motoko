import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import type { SubmitResult } from "../session.ts";

import { inAnyOrder } from "./delegates.ts";
import {
  assertEqual,
  callId,
  callTool,
  childrenOf,
  eventOf,
  eventually,
  fail,
  inputsOf,
  isRunEnd,
  readUntil,
  replayedEvents,
  runEndsOf,
  show,
  showsChild,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

/** Work a crash cuts off, which the runtime that recovers carries on. */
export const recoveryCases: Record<string, RuntimeCase> = {
  async "sends a model request a crash cut off again, and ends the run once"({ instance, script, crash }) {
    const sent = Promise.withResolvers<void>();
    const crashed = Promise.withResolvers<void>();
    script([
      async () => {
        sent.resolve();
        await crashed.promise;
        return fauxAssistantMessage("Too late.");
      },
      fauxAssistantMessage("Hello again."),
      fauxAssistantMessage("Still here."),
    ]);
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Hi", requestId: "m1" });
    await sent.promise;

    const { instance: recovered } = await crash();
    crashed.resolve();
    const session = recovered.session(id);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Hello again." }, "the answer");
    // The next input bounds the first run's events, so an end the run took twice shows before it.
    const next = await session.submit({ text: "Still there?", requestId: "m2" });
    const items = await readUntil(session, (event) => event.type === "user" && event.text === "Still there?");
    const first = items.slice(0, -1);
    assertEqual(
      inputsOf(first).map(({ text }) => text),
      ["Hi"],
      "the inputs of the run",
    );
    assertEqual(
      replayedEvents(first).flatMap((event) => (event.type === "assistant:end" ? [event.text] : [])),
      ["Hello again."],
      "the run's answers",
    );
    assertEqual(runEndsOf(first), [{ type: "run:end", reason: "done" }], "the run's ends");
    assertEqual(
      await session.wait(next.submissionId),
      { status: "answered", text: "Still here." },
      "the answer to the next input",
    );
  },

  async "ends an unsafe call a crash cut off as aborted, runs it no more, and the run goes on"({
    instance,
    script,
    ran,
    release,
    crash,
  }) {
    script([callTool("hold", {}, "call-1"), fauxAssistantMessage("It was cut off.")]);
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Hold on", requestId: "m1" });
    await eventually(() => ran.includes("hold"), "the call of hold");

    const { instance: recovered } = await crash();
    release();
    const session = recovered.session(id);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "It was cut off." }, "the answer");
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "aborted", "the end of the call a crash cut off");
    assertEqual(ran, ["hold"], "what the tools ran");
  },

  async "keeps a call waiting for approval across a crash, and runs it once it is approved"({
    instance,
    script,
    ran,
    crash,
  }) {
    script([callTool("remove", { key: "a" }, "call-1"), fauxAssistantMessage("Deleted.")]);
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Delete a", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "approval:request");

    const { instance: recovered } = await crash();
    const session = recovered.session(id);
    const toolCallId = await callId(session, "call-1");
    assertEqual(
      await session.approve([{ toolCallId, approved: true }]),
      [{ toolCallId, outcome: "applied" }],
      "the decision",
    );
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Deleted." }, "the answer");
    assertEqual(ran, ["remove a"], "what the tools ran");
  },

  async "tells a safe call a crash cut off who approved it again, and its requestId, when it runs once more"({
    instance,
    script,
    ran,
    approvals,
    requestIds,
    release,
    crash,
  }) {
    script([callTool("erase", { key: "a" }, "call-1"), fauxAssistantMessage("Erased.")]);
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Erase a", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "approval:request");
    const toolCallId = await callId(instance.session(id), "call-1");
    await instance.session(id).approve([{ toolCallId, approved: true }]);
    await eventually(() => ran.includes("erase a"), "the call of erase");

    const { instance: recovered } = await crash();
    release();
    const session = recovered.session(id);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Erased." }, "the answer");
    assertEqual(ran, ["erase a", "erase a"], "what the tools ran");
    assertEqual(
      approvals,
      [
        { toolCallId, approvedBy: "operator" },
        { toolCallId, approvedBy: "operator" },
      ],
      "who approved the call, as each of its runs read it",
    );
    assertEqual(requestIds, [requestIds[0], requestIds[0]], "the request ID each run of the call got");
  },

  async "keeps a deferred call's reply address across a crash, and takes the reply sent to it"({
    instance,
    script,
    asked,
    lastMessages,
    crash,
  }) {
    script([callTool("ask", { question: "Why?" }, "call-1"), fauxAssistantMessage("Bob says: because.")]);
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Ask Bob why", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "reply:wait");
    const [{ replyTo } = fail("the call asked nobody")] = asked;

    const { instance: recovered } = await crash();
    const session = recovered.session(id);
    assertEqual(
      await session.reply({ toolCallId: replyTo.toolCallId, token: replyTo.token, text: "Because." }),
      { outcome: "applied" },
      "the reply",
    );
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Bob says: because." }, "the answer");
    assertEqual(
      asked.map((each) => each.replyTo),
      [replyTo],
      "the addresses the call handed out",
    );
    if (!lastMessages.at(-1)?.includes("Because."))
      fail(`the model never read the reply; it read ${show(lastMessages)}`);
  },

  async "keeps the child sessions of a delegate's call across a crash, starts it no more, and finishes it with every answer"({
    instance,
    script,
    council,
    crash,
  }) {
    const crashed = Promise.withResolvers<void>();
    let requests = 0;
    const cutOff: FauxResponseStep = async () => {
      requests += 1;
      await crashed.promise;
      return fauxAssistantMessage("Too late.");
    };
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      ...inAnyOrder({ "Apples: Which?": cutOff, "Bananas: Which?": cutOff, "Doubt: Which?": cutOff }),
      ...inAnyOrder({
        "Apples: Which?": fauxAssistantMessage("Red ones."),
        "Bananas: Which?": fauxAssistantMessage("Ripe ones."),
        "Doubt: Which?": callTool("answer", { doubt: "All." }, "a-1"),
      }),
      fauxAssistantMessage("Both."),
    ]);
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Which fruit?", requestId: "m1" });
    const children = childrenOf(await readUntil(instance.session(id), showsChild), "c-1");
    await eventually(() => requests === 3, "every sub-agent's request");

    const { instance: recovered } = await crash();
    crashed.resolve();
    const session = recovered.session(id);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Both." }, "the answer");
    const items = await readUntil(session, isRunEnd);
    assertEqual(childrenOf(items, "c-1"), children, "the call's child sessions");
    assertEqual(council.started.length, 1, "the runs of start");
    assertEqual(
      council.finished.map(({ answers }) => answers.map(({ text }) => text)),
      [["Red ones.", "Ripe ones.", '{"doubt":"All."}']],
      "what finish ran on",
    );
    assertEqual((await recovered.export()).sessions.length, 4, "the sessions the instance holds");
  },

  async "delivers an ask's answer that a crash cut off once the runtime recovers"({
    runtime,
    agent,
    instance,
    script,
    whenAsked,
    delivered,
    lastMessages,
    holdDeliveries,
    crash,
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
    holdDeliveries();
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Ask Bob why", requestId: "m1" });
    await eventually(() => delivered.length === 1, "the delivery of the answer");

    const { instance: recovered } = await crash();
    const session = recovered.session(id);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Bob says: because." }, "the answer");
    if (!lastMessages.at(-1)?.includes("Because."))
      fail(`the asking call did not return the answer; the model read ${show(lastMessages)}`);
    assertEqual(
      delivered.map(({ text, isError }) => ({ text, isError })),
      [
        { text: "Because.", isError: false },
        { text: "Because.", isError: false },
      ],
      "the deliveries, before the crash and after",
    );
    assertEqual(submitted.length, 1, "the ask's submissions");
  },
};
