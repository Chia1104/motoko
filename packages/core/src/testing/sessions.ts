import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

import { encodeCursor } from "@chia1104/motoko-wire";

import { SUMMARY_PROMPT, SUMMARY_SYSTEM_PROMPT, summaryText } from "../compaction.ts";
import { InvalidCursorError, InvalidRequestError, SessionNotFoundError } from "../errors.ts";
import type { SessionOptions } from "../session.ts";

import {
  fail,
  show,
  assertEqual,
  assertSameText,
  textOfMessage,
  assertRejects,
  readUntil,
  readToNow,
  callId,
  inputsOf,
  foldItems,
  isRunEnd,
  runEnds,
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

  async "ends a run done at a reply that stops for tool use but calls none, which answers"({ instance, script }) {
    script([fauxAssistantMessage("Hello there.", { stopReason: "toolUse" })]);
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Hello there." }, "the outcome");
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "run:end"), { type: "run:end", reason: "done" }, "the run's end");
  },

  async "creates one session per requestId, and lists sessions oldest first, titled by their first message"({
    instance,
    agent,
    script,
  }) {
    script([fauxAssistantMessage("Noted.")]);
    const first = await instance.createSession({ requestId: "create-1" });
    assertEqual(
      await instance.createSession({ requestId: "create-1", tools: ["lookup"] }),
      first,
      "a createSession retried with other options",
    );
    assertEqual(
      (await instance.session(first.id).settings()).tools,
      agent.tools.map((tool) => tool.name),
      "the tools of the session it returned",
    );
    const second = await instance.createSession({ metadata: { project: "p" } });
    if (second.id === first.id) fail("two createSession calls without a requestId made one session");
    const create = () => instance.createSession({ requestId: "create-2" });
    const [third, ...together] = await Promise.all([create(), create(), create()]);
    assertEqual(together, [third, third], "the createSession calls made at once with one requestId");
    await instance.session(first.id).submit({ text: "Buy apples", requestId: "m1" });
    await readUntil(instance.session(first.id), isRunEnd);
    const listed = await instance.listSessions();
    assertEqual(
      listed.map(({ id, title, metadata }) => ({ id, title, metadata })),
      [{ id: first.id, title: "Buy apples" }, { id: second.id, metadata: { project: "p" } }, { id: third.id }],
      "the listed sessions",
    );
    for (const info of listed) {
      assertEqual(await instance.session(info.id).info(), info, "the session's own info, beside the list's");
    }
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
    const viewed = async () => foldItems(await readToNow(session)).status;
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
    assertEqual((await session.info()).status, "awaiting_approval", "the session's own info while the call waits");
    assertEqual((await session.rename("Erasing")).status, "awaiting_approval", "the renamed session's status");
    assertEqual(
      (await instance.createSession({ requestId: "create-1" })).status,
      "awaiting_approval",
      "the status a retried createSession answers",
    );
    await session.approve([{ toolCallId: await callId(session, "er-1"), approved: true }]);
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
      inputsOf(items).map(({ text }) => text),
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
      inputsOf(items).map(({ text }) => text),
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
    const view = foldItems(live);
    const inputIndex = live.findIndex((item) => item.event.type === "user");
    for (const [index, { cursor, event }] of live.slice(0, -1).entries()) {
      const back = await readUntil(session, isRunEnd, cursor);
      if (index >= inputIndex && back.some((item) => item.event.type === "user")) {
        fail(`resuming after ${event.type} sent the input again`);
      }
      assertEqual(foldItems([...live.slice(0, index + 1), ...back]), view, `the view resumed after ${event.type}`);
    }
  },

  async "refuses a cursor that is not one of the session's, and answers one past its newest entry with stream:reset and a full replay"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Hello there.")]);
    const session = instance.session((await instance.createSession()).id);
    const other = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Hi", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    await assertRejects(() => readToNow(session, "garbage"), InvalidCursorError, "a string that is no cursor");
    await assertRejects(
      () => readToNow(other, items.at(-1)!.cursor),
      InvalidCursorError,
      "a cursor of another session",
    );
    const again = await readUntil(session, isRunEnd, encodeCursor({ session: session.id, entry: 999_999 }));
    assertEqual(again[0]?.event, { type: "stream:reset" }, "the first event");
    assertEqual(foldItems(again), foldItems(items), "the view the replay folds into");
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
    assertEqual(foldItems(await readToNow(session)), foldItems(first), "the view read to the newest commit");
    const cursor = first.at(-1)!.cursor;
    await session.submit({ text: "What is p?", requestId: "m2" });
    const second = await readUntil(session, isRunEnd, cursor);
    const rest = await readToNow(session, cursor);
    assertEqual(inputsOf(rest), [{ text: "What is p?", steer: undefined }], "the inputs read after the cursor");
    assertEqual(foldItems([...first, ...rest]), foldItems([...first, ...second]), "the view read on from the cursor");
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
    const view = foldItems(await readToNow(session));
    assertEqual(
      { status: view.status, pendingApprovals: view.pendingApprovals },
      { status: "awaiting_approval", pendingApprovals: [await callId(session, "rm-1")] },
      "the view read while the call waits",
    );
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
    await readUntil(session, isRunEnd);
  },

  async "configures what a session runs with, and null puts back the defaults"({
    instance,
    agent,
    script,
    requested,
    defaultModel,
    reasoningModel,
  }) {
    script([fauxAssistantMessage("Thought."), fauxAssistantMessage("Plain.")]);
    const options = {
      model: reasoningModel,
      thinkingLevel: "low",
      maxTurns: 3,
      maxToolCalls: 5,
      maxRunCost: 0.5,
      tools: ["lookup"],
      metadata: { project: "p" },
    } as const;
    const session = instance.session((await instance.createSession(options)).id);
    assertEqual(await session.settings(), options, "the settings it was created with");
    const change = {
      thinkingLevel: "high",
      maxTurns: 2,
      maxToolCalls: 4,
      maxRunCost: 2,
      metadata: { pinned: true },
    } as const;
    await session.configure(change);
    assertEqual(await session.settings(), { ...options, ...change }, "the settings after the change");
    assertEqual((await instance.listSessions())[0]?.metadata, change.metadata, "the listed metadata");
    await session.wait((await session.submit({ text: "Think", requestId: "m1" })).submissionId);
    await session.configure({
      model: null,
      thinkingLevel: null,
      maxTurns: null,
      maxToolCalls: null,
      maxRunCost: null,
      tools: null,
      metadata: null,
    });
    assertEqual(
      await session.settings(),
      { model: defaultModel, thinkingLevel: "off", tools: agent.tools.map((tool) => tool.name) },
      "the settings after null",
    );
    await session.wait((await session.submit({ text: "Again", requestId: "m2" })).submissionId);
    assertEqual(
      requested,
      [{ modelId: reasoningModel.modelId, reasoning: "high" }, { modelId: defaultModel.modelId }],
      "the model requests",
    );
  },

  async "refuses a turn limit, a tool call limit, a cost limit, a tool and a tier that createSession and configure do not take, rejecting rather than throwing, and changes nothing"({
    instance,
  }) {
    const session = instance.session((await instance.createSession()).id);
    const before = await session.settings();
    const refused: [SessionOptions, typeof TypeError | typeof RangeError][] = [
      [{ maxTurns: 0 }, RangeError],
      [{ maxTurns: 1.5 }, RangeError],
      [{ maxToolCalls: 0 }, RangeError],
      [{ maxRunCost: 0 }, RangeError],
      [{ tools: ["clock"] }, TypeError],
      [{ tools: { remove: ["clock"] } }, TypeError],
      [{ requiresApproval: ["admin"] }, TypeError],
      [{ requiresApproval: { remove: ["admin"] } }, TypeError],
    ];
    for (const [options, type] of refused) {
      await assertRejects(() => instance.createSession(options), type, `createSession with ${show(options)}`);
      let call: Promise<void>;
      try {
        call = session.configure({ thinkingLevel: "high", ...options });
      } catch (error) {
        fail(`configure with ${show(options)} threw ${String(error)} instead of rejecting`);
      }
      await assertRejects(() => call, type, `configure with ${show(options)}`);
    }
    assertEqual((await instance.listSessions()).length, 1, "the sessions");
    assertEqual(await session.settings(), before, "the settings after the refused changes");
  },

  async "refuses metadata that is not a JSON object with a TypeError, changing nothing"({ instance }) {
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    const refused = [[1], "p", { at: new Date(0) }, { n: Number.NaN }, { list: Array(1) }, cycle];
    const { id } = await instance.createSession({ metadata: { project: "p" } });
    const session = instance.session(id);
    for (const [index, value] of refused.entries()) {
      // SAFETY: what a caller that does not typecheck may give.
      const metadata = value as never;
      await assertRejects(() => instance.createSession({ metadata }), TypeError, `createSession with value ${index}`);
      await assertRejects(
        () => session.configure({ metadata, maxTurns: 2 }),
        TypeError,
        `configure with value ${index}`,
      );
    }
    const { maxTurns, metadata } = await session.settings();
    assertEqual({ maxTurns, metadata }, { metadata: { project: "p" } }, "the settings after the refused changes");
    assertEqual((await instance.listSessions()).length, 1, "the number of sessions");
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

  async "keeps a title on one line of up to 100 characters, and refuses to rename to a blank or longer one"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Noted.")]);
    const session = instance.session((await instance.createSession()).id);
    const listed = async () => (await instance.listSessions())[0]?.title;
    assertEqual((await session.rename("  Kyoto,\n spring ")).title, "Kyoto, spring", "the renamed session");
    for (const title of [" \n\t ", "x".repeat(101), "\ud800"]) {
      await assertRejects(() => session.rename(title), InvalidRequestError, `a rename to ${show(title)}`);
    }
    assertEqual(await listed(), "Kyoto, spring", "the title after the refused renames");
    assertEqual((await session.rename(null)).title, undefined, "the title after null, with no message");
    await session.rename("Kyoto");
    // A character here is a code point, which may take two UTF-16 units.
    await session.submit({ text: `Plan\n\t${"🙂".repeat(120)}`, requestId: "m1" });
    assertEqual(await listed(), "Kyoto", "the title after the first message");
    assertEqual((await session.rename(null)).title, `Plan ${"🙂".repeat(95)}`, "the title after null");
  },

  async "deletes a session, so it leaves the list, its requestId is free, and its calls reject with SessionNotFoundError"({
    instance,
  }) {
    const kept = await instance.createSession();
    const doomed = await instance.createSession({ requestId: "create-1" });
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
    await assertRejects(() => instance.session(doomed.id).info(), SessionNotFoundError, "the deleted session's info");
    const again = await instance.createSession({ requestId: "create-1" });
    if (again.id === doomed.id) fail("a createSession with the deleted session's requestId returned that session");
    await assertRejects(() => instance.session(doomed.id).settings(), SessionNotFoundError, "its settings");
  },

  async "rejects calls on a session the instance does not hold with SessionNotFoundError"({ instance }) {
    await assertRejects(
      () => instance.session("999").submit({ text: "Hi", requestId: "m1" }),
      SessionNotFoundError,
      "a submit",
    );
    await assertRejects(() => instance.session("999").abort(), SessionNotFoundError, "an abort");
    await assertRejects(() => instance.session("nope").rename("Gone"), SessionNotFoundError, "a rename");
    await assertRejects(() => instance.session("nope").info(), SessionNotFoundError, "an info");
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
    // The summary waits until the reader saw `compaction:start`, which no replay shows.
    const { promise: started, resolve: start } = Promise.withResolvers<void>();
    let summarized: readonly Message[] = [];
    let read: readonly Message[] = [];
    script([
      callTool("lookup", { key: "" }, "l-1"),
      fauxAssistantMessage("Noted the first."),
      fauxAssistantMessage("Noted the second."),
      async (context) => {
        summarized = context.messages;
        await started;
        // One is going, so this asks for no second summary.
        await session.compact();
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
    const items = await readUntil(session, (event) => {
      if (event.type === "compaction:start") start();
      return event.type === "compaction:end";
    });
    assertEqual(
      eventOf(items, "compaction:start"),
      { type: "compaction:start", reason: "manual" },
      "the compaction's start",
    );
    assertEqual(eventOf(items, "compaction:end"), { type: "compaction:end" }, "the compaction's end");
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
    let read: string[] = [];
    script([
      fauxAssistantMessage("Noted the first."),
      fauxAssistantMessage("Noted the second."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "The summary was refused" }),
      ({ messages }) => {
        read = messages.map(textOfMessage);
        return fauxAssistantMessage("Apples.");
      },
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
    const view = foldItems(await readUntil(session, runEnds(3)));
    assertEqual(lastMessages.length, 4, "the model requests");
    if (!["FIRST-NOTE", "SECOND-NOTE"].every((note) => read.some((text) => text.includes(note)))) {
      fail(`the model should read both notes; it read ${show(read.map((text) => text.slice(0, 60)))}`);
    }
    if (view.items.some((item) => item.kind === "compaction")) fail("the view shows a summary");
  },
};
