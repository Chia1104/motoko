import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

import { foldEvents } from "@chia1104/motoko-wire";

import { SUMMARY_PROMPT, SUMMARY_SYSTEM_PROMPT, summaryText } from "../compaction.ts";
import { SessionNotFoundError } from "../errors.ts";

import {
  fail,
  show,
  assertEqual,
  assertSameText,
  textOfMessage,
  assertRejects,
  readUntil,
  readToNow,
  inputsOf,
  isRunEnd,
  runEnds,
  replayedEvents,
  typesOf,
  runEndsOf,
  eventOf,
  callTool,
  long,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

/** Sessions and what they hold: creating, listing, submitting, resuming a stream, settings, and compaction. */
export const sessionsCases: Record<string, RuntimeCase> = {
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

  async "answers each session with its status as its view folds it: awaiting_approval while a call waits for a decision, running while the run goes on, idle before and after"({
    instance,
    script,
    release,
  }) {
    script([callTool("erase", { key: "a" }, "er-1"), fauxAssistantMessage("Erased.")]);
    const created = await instance.createSession({ requestId: "create-1" });
    assertEqual(created.status, "idle", "the created session's status");
    const other = await instance.createSession();
    const session = instance.session(created.id);
    const statuses = async () => (await instance.listSessions()).map(({ id, status }) => ({ id, status }));
    const viewed = async () => foldEvents((await readToNow(session)).map((item) => item.event)).status;
    await session.submit({ text: "Erase a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(
      await statuses(),
      [
        { id: created.id, status: "awaiting_approval" },
        { id: other.id, status: "idle" },
      ],
      "the listed statuses while the call waits",
    );
    assertEqual(await viewed(), "awaiting_approval", "the view's status while the call waits");
    assertEqual((await session.rename("Erasing")).status, "awaiting_approval", "the renamed session's status");
    assertEqual(
      (await instance.createSession({ requestId: "create-1" })).status,
      "awaiting_approval",
      "the status a retried createSession answers",
    );
    await session.approve([{ toolCallId: "er-1", approved: true }]);
    await readUntil(session, (event) => event.type === "approval:resolved");
    assertEqual(
      await statuses(),
      [
        { id: created.id, status: "running" },
        { id: other.id, status: "idle" },
      ],
      "the listed statuses while the call runs",
    );
    assertEqual(await viewed(), "running", "the view's status while the call runs");
    release();
    await readUntil(session, isRunEnd);
    assertEqual(
      await statuses(),
      [
        { id: created.id, status: "idle" },
        { id: other.id, status: "idle" },
      ],
      "the listed statuses once the run ended",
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

  async "ends a stream read with live false at the newest commit, into the view a live reader folds, from a cursor too"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Apples."), fauxAssistantMessage("Pears.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is a?", requestId: "m1" });
    const first = await readUntil(session, isRunEnd);
    assertEqual(
      foldEvents((await readToNow(session)).map((item) => item.event)),
      foldEvents(first.map((item) => item.event)),
      "the view read to the newest commit",
    );
    const cursor = first.at(-1)!.cursor;
    await session.submit({ text: "What is p?", requestId: "m2" });
    const second = await readUntil(session, isRunEnd, cursor);
    const rest = await readToNow(session, cursor);
    assertEqual(inputsOf(rest), [{ text: "What is p?", steer: undefined }], "the inputs read after the cursor");
    assertEqual(
      foldEvents([...first, ...rest].map((item) => item.event)),
      foldEvents([...first, ...second].map((item) => item.event)),
      "the view read on from the cursor",
    );
  },

  async "ends a stream read with live false while a call waits for approval, with the call waiting"({
    instance,
    script,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    const view = foldEvents((await readToNow(session)).map((item) => item.event));
    assertEqual(
      { status: view.status, pendingApprovals: view.pendingApprovals },
      { status: "awaiting_approval", pendingApprovals: ["rm-1"] },
      "the view read while the call waits",
    );
    await session.approve([{ toolCallId: "rm-1", approved: true }]);
    await readUntil(session, isRunEnd);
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
    const submitted = await session.submit({ text: "Buy apples", requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual((await session.rename("Groceries")).title, "Groceries", "the renamed session");
    assertEqual(
      (await instance.listSessions()).map((info) => info.title),
      ["Groceries"],
      "the listed title",
    );
    // A submit returns the title the session had as it admitted the input.
    assertEqual(await session.submit({ text: "Buy apples", requestId: "m1" }), submitted, "a retry after the rename");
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
