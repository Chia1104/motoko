import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import { ApprovalNotPendingError, SessionNotFoundError, SessionOwnedError } from "../errors.ts";
import type { ToolResult } from "../tool.ts";
import { sumSpent } from "../usage.ts";

import {
  assertEqual,
  assertRejects,
  callId,
  callTool,
  childOf,
  childrenOf,
  eventOf,
  eventually,
  fail,
  foldItems,
  inputsOf,
  isRunEnd,
  PIXEL,
  readToNow,
  readUntil,
  runEnds,
  runEndsOf,
  show,
  showsChild,
} from "./harness.ts";
import type { Council, RuntimeCase } from "./harness.ts";

/**
 * The replies to requests that come in any order, as those of child sessions that run at once do: each request gets the
 * reply of the first text its newest message holds.
 */
export const inAnyOrder = (replies: Readonly<Record<string, FauxResponseStep>>): FauxResponseStep[] =>
  Object.keys(replies).map((): FauxResponseStep => async (context, options, state, model) => {
    const newest = show(context.messages.at(-1));
    const [, reply] =
      Object.entries(replies).find(([text]) => newest.includes(text)) ?? fail(`no reply is scripted for ${newest}`);
    return typeof reply === "function" ? reply(context, options, state, model) : reply;
  });

/** Delegates: the child sessions their calls make, and what comes of them. */
export const delegatesCases: Record<string, RuntimeCase> = {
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
    const { title, status } = await child.info();
    assertEqual({ title, status }, { title: "Find the note on a", status: "idle" }, "the child's info");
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

  async "makes a child session for each delegate's call, also a later round's call the model gave an earlier call's id"({
    instance,
    script,
  }) {
    script([
      callTool("research", { task: "Find the note on a" }, "same"),
      fauxAssistantMessage("Note a says apples."),
      fauxAssistantMessage("The note says apples."),
      callTool("research", { task: "Find the note on b" }, "same"),
      fauxAssistantMessage("Note b says bananas."),
      fauxAssistantMessage("The note says bananas."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait((await session.submit({ text: "Research a", requestId: "m1" })).submissionId);
    const second = await session.submit({ text: "Research b", requestId: "m2" });
    assertEqual(
      await session.wait(second.submissionId),
      { status: "answered", text: "The note says bananas." },
      "the answer of the run whose call reused the id",
    );
    const children = (await readUntil(session, runEnds(2))).flatMap(({ event }) =>
      event.type === "tool:update" ? (event.children ?? []).map(({ sessionId }) => sessionId) : [],
    );
    assertEqual(new Set(children).size, 2, "the child sessions the two calls made");
    const last = await readUntil(instance.session(children[1]!), isRunEnd);
    assertEqual(inputsOf(last), [{ text: "Find the note on b", steer: undefined }], "the second child's input");
  },

  async "aborts a delegate's child session with its parent's run"({ instance, script }) {
    script([callTool("research", { task: "Wait" }, "d-1"), callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Research", requestId: "m1" });
    const childId = childOf(await readUntil(session, showsChild), "d-1");
    const child = instance.session(childId);
    await readUntil(child, (event) => event.type === "tool:start");
    await session.abort();
    const ended = await readUntil(session, isRunEnd);
    assertEqual(runEndsOf(ended)[0]?.reason, "aborted", "the parent's run's end");
    assertEqual(runEndsOf(await readUntil(child, isRunEnd))[0]?.reason, "aborted", "the child's run's end");
    // A reader that comes after the abort still finds the child.
    assertEqual(childOf(ended, "d-1"), childId, "the child the call names once the abort ended it");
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
    const toolCallId = await callId(child, "r-1");
    await assertRejects(
      () => session.approve([{ toolCallId, approved: true }]),
      ApprovalNotPendingError,
      "the parent's decision for the child's call",
    );
    assertEqual(
      await child.approve([{ toolCallId, approved: true }]),
      [{ toolCallId, outcome: "applied" }],
      "the child's decision",
    );
    assertEqual(runEndsOf(await readUntil(session, isRunEnd))[0]?.reason, "done", "the parent's run's end");
    assertEqual(ran, ["remove a"], "what the tools ran");
  },

  async "lists a session as awaiting_approval while a call of its delegate's child session waits for a decision, which its own view shows as running"({
    instance,
    script,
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
    assertEqual(
      (await instance.listSessions()).map((info) => ({ id: info.id, status: info.status })),
      [{ id, status: "awaiting_approval" }],
      "the listed sessions while the child's call waits",
    );
    assertEqual((await session.info()).status, "awaiting_approval", "the parent's info");
    assertEqual((await child.info()).status, "awaiting_approval", "the child's info");
    assertEqual(foldItems(await readToNow(session)).status, "running", "the parent's own view");
    assertEqual((await session.rename("Research")).status, "awaiting_approval", "the renamed parent's status");
    await child.approve([{ toolCallId: await callId(child, "r-1"), approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(
      (await instance.listSessions()).map((info) => info.status),
      ["idle"],
      "the listed status once the run ended",
    );
  },

  async "runs a delegate's tasks at once, each in a child session of its own, then finishes the call with their answers in the order of the tasks"({
    instance,
    script,
    council,
    lastMessages,
  }) {
    const together = Promise.withResolvers<void>();
    let requests = 0;
    // Each task's reply waits until every task was asked, which only child sessions that run at once get to.
    const met = async () => {
      requests += 1;
      if (requests === 3) together.resolve();
      await together.promise;
    };
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      ...inAnyOrder({
        "Apples: Which?": async () => {
          await met();
          return fauxAssistantMessage("Red ones.");
        },
        "Bananas: Which?": async () => {
          await met();
          return fauxAssistantMessage("Ripe ones.");
        },
        "Doubt: Which?": async () => {
          await met();
          return callTool("answer", { doubt: "All of them." }, "a-1");
        },
      }),
      fauxAssistantMessage("Red apples and ripe bananas."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Which fruit?", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(runEndsOf(items), [{ type: "run:end", reason: "done" }], "the run's end");

    const children = childrenOf(items, "c-1");
    assertEqual(
      children.map(({ key, agent }) => ({ key, agent })),
      [
        { key: "apples", agent: "conformance-researcher" },
        { key: "bananas", agent: "conformance-researcher" },
        { key: "conformance-skeptic", agent: "conformance-skeptic" },
      ],
      "the child sessions the call shows",
    );
    assertEqual(new Set(children.map(({ sessionId }) => sessionId)).size, 3, "the child sessions' ids");
    const [apples, bananas, doubt] = children;
    const requestId = council.started[0]?.requestId ?? fail("start never ran");
    assertEqual(council.started, [{ question: "Which?", requestId }], "what start ran on");
    assertEqual(
      council.finished,
      [
        {
          question: "Which?",
          requestId,
          answers: [
            { ...apples, text: "Red ones.", isError: false },
            { ...bananas, text: "Ripe ones.", isError: false },
            { ...doubt, text: '{"doubt":"All of them."}', isError: false, data: { doubt: "All of them." } },
          ],
          state: { asked: "Which?" },
        },
      ],
      "what finish ran on",
    );
    const end = eventOf(items, "tool:end");
    assertEqual({ status: end?.status, details: end?.details }, { status: "ok", details: { answers: 3 } }, "the end");
    if (!lastMessages.at(-1)?.includes("apples: Red ones.; bananas: Ripe ones.; conformance-skeptic:"))
      fail(`the call did not return what finish made; the model read ${show(lastMessages)}`);
    const tasks = await Promise.all(
      children.map(async ({ sessionId }) => inputsOf(await readUntil(instance.session(sessionId), isRunEnd))),
    );
    assertEqual(
      tasks.flat().map(({ text }) => text),
      ["Apples: Which?", "Bananas: Which?", "Doubt: Which?"],
      "the children's inputs",
    );
    assertEqual(
      (await instance.listSessions()).map((info) => info.id),
      [id],
      "the instance's sessions",
    );
    const spent = await Promise.all(children.map(({ sessionId }) => instance.session(sessionId).usage()));
    const family = await session.usage();
    if (family.total.output <= sumSpent(spent).total.output)
      fail("the session's usage misses its children's or its own");
  },

  async "gives a later call the model gave an earlier call's id a requestId of its own"({ instance, script, council }) {
    council.start = async () => ({ text: "No need." });
    script([
      callTool("council", { question: "One?" }, "same"),
      callTool("council", { question: "Two?" }, "same"),
      fauxAssistantMessage("Neither."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Which?", requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual(
      council.started.map(({ question }) => question),
      ["One?", "Two?"],
      "what start ran on",
    );
    assertEqual(new Set(council.started.map(({ requestId }) => requestId)).size, 2, "the calls' requestIds");
  },

  async "keeps a sub-agent's provider error out of what its parent's model reads, and shows it in the child's stream"({
    instance,
    script,
    lastMessages,
  }) {
    const refused = "401 Incorrect API key provided: sk-secret";
    script([
      callTool("research", { task: "Look into it" }, "r-1"),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: refused }),
      fauxAssistantMessage("Research failed."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Research it", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    const read = lastMessages.at(-1) ?? "";
    if (!read.includes("The sub-agent ended without an answer (model_error).") || read.includes("sk-secret")) {
      fail(`the parent's model read ${read}`);
    }
    if (show(items).includes("sk-secret")) fail("the parent's stream quotes the sub-agent's provider");
    const child = await readUntil(instance.session(childOf(items, "r-1")), isRunEnd);
    assertEqual(
      eventOf(child, "run:end"),
      { type: "run:end", reason: "error", code: "model_error", error: refused },
      "the child's end",
    );
  },

  async "gives finish an error for a sub-agent whose run ended without an answer, beside the others' answers"({
    instance,
    script,
    council,
  }) {
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      ...inAnyOrder({
        "Apples: Which?": fauxAssistantMessage("Red ones."),
        "Bananas: Which?": callTool("wait", {}, "w-1"),
        "Doubt: Which?": callTool("answer", { doubt: "All." }, "a-1"),
      }),
      fauxAssistantMessage("Red apples."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Which fruit?", requestId: "m1" });
    const bananas = instance.session(childrenOf(await readUntil(session, showsChild), "c-1")[1]!.sessionId);
    await readUntil(bananas, (event) => event.type === "tool:start");
    assertEqual(council.finished, [], "what finish ran on while a sub-agent works");
    await bananas.abort();
    assertEqual(eventOf(await readUntil(session, isRunEnd), "tool:end")?.status, "ok", "the call's end");
    assertEqual(council.finished.length, 1, "the runs of finish");
    assertEqual(
      council.finished[0]!.answers.map(({ key, isError, reason, code }) => ({ key, isError, reason, code })),
      [
        { key: "apples", isError: false, reason: undefined, code: undefined },
        { key: "bananas", isError: true, reason: "aborted", code: "aborted" },
        { key: "conformance-skeptic", isError: false, reason: undefined, code: undefined },
      ],
      "the answers",
    );
  },

  async "ends the call without a child session when start returns a result, throws, or gives tasks no runtime takes"({
    instance,
    script,
    council,
    lastMessages,
  }) {
    const starts: [NonNullable<Council["start"]>, "ok" | "error", string][] = [
      [async () => ({ text: "Nothing to ask.", details: { asked: false } }), "ok", "Nothing to ask."],
      [async () => Promise.reject(new Error("The council is away.")), "error", "The council is away."],
      [async () => ({ tasks: [] }), "error", "started no task"],
      [
        async (question, { researcher }) => ({
          tasks: [
            { agent: researcher, task: question },
            { agent: researcher, task: question },
          ],
        }),
        "error",
        "two tasks the key",
      ],
    ];
    const session = instance.session((await instance.createSession()).id);
    for (const [index, [start, status, text]] of starts.entries()) {
      council.start = start;
      script([callTool("council", { question: "Which?" }, `c-${index}`), fauxAssistantMessage("I see.")]);
      await session.submit({ text: "Which fruit?", requestId: `m${index}` });
      const items = await readUntil(session, runEnds(index + 1));
      const end = eventOf(items.toReversed(), "tool:end");
      assertEqual(end?.status, status, `the end of a call that reads ${text}`);
      if (index === 0) assertEqual(end?.details, { asked: false }, "the details start returned");
      if (lastMessages.at(-1)?.includes(text) !== true) {
        fail(`the model did not read "${text}"; it read ${show(lastMessages.at(-1))}`);
      }
      if (items.some(({ event }) => showsChild(event))) fail(`the call that reads "${text}" shows a child session`);
    }
    assertEqual(council.finished, [], "what finish ran on");
    assertEqual((await instance.export()).sessions.length, 1, "the sessions the instance holds");
  },

  async "returns the images finish gives, and ends the call with an error when it throws, its children still shown"({
    instance,
    script,
    council,
    lastMessages,
    requests,
  }) {
    council.start = async (question, { researcher }) => ({ tasks: [{ agent: researcher, task: question }] });
    council.finish = async () => ({ text: "A chart.", images: [PIXEL] });
    const session = instance.session((await instance.createSession()).id);
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      fauxAssistantMessage("Red ones."),
      fauxAssistantMessage("I see a dot."),
    ]);
    await session.submit({ text: "Which fruit?", requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual(
      requests.at(-1)?.at(-1)?.content,
      [
        { type: "text", text: "A chart." },
        { type: "image", ...PIXEL },
      ],
      "the result the model read",
    );

    council.finish = async () => Promise.reject(new Error("Nobody counted."));
    script([
      callTool("council", { question: "Which?" }, "c-2"),
      fauxAssistantMessage("Red ones."),
      fauxAssistantMessage("Too bad."),
    ]);
    await session.submit({ text: "Again?", requestId: "m2" });
    await readUntil(session, runEnds(2));
    const items = await readUntil(session, runEnds(2));
    assertEqual(eventOf(items.toReversed(), "tool:end")?.status, "error", "the end of the call whose finish threw");
    if (lastMessages.at(-1)?.includes("Nobody counted.") !== true) fail("the model did not read what finish threw");
    // A task without a key goes by its agent's kind.
    assertEqual(childrenOf(items, "c-2")[0]?.key, "conformance-researcher", "the child the call shows");
  },

  async "shows the details finish gives, `null` too and with isError, and none for a finish that gives none"({
    instance,
    script,
    council,
  }) {
    council.start = async (question, { researcher }) => ({ tasks: [{ agent: researcher, task: question }] });
    const session = instance.session((await instance.createSession()).id);
    const given: Pick<ToolResult, "details" | "isError">[] = [
      { details: { votes: 1 } },
      { details: null },
      {},
      { details: { votes: 0 }, isError: true },
    ];
    for (const [index, { isError, ...details }] of given.entries()) {
      council.finish = async () => ({ text: "Counted.", ...details, ...(isError !== undefined && { isError }) });
      script([
        callTool("council", { question: "Which?" }, `c-${index}`),
        fauxAssistantMessage("Red ones."),
        fauxAssistantMessage("Noted."),
      ]);
      await session.submit({ text: "Which fruit?", requestId: `m${index}` });
      const items = await readUntil(session, runEnds(index + 1));
      const end = eventOf(items.toReversed(), "tool:end") ?? fail(`no call ended; read ${show(items)}`);
      assertEqual("details" in end ? { details: end.details } : {}, details, "the details of the call's end");
      assertEqual(end.status, isError === true ? "error" : "ok", "the call's end");
    }
  },

  async "runs a child session on its task's model, thinking level and turns, else its parent's"({
    instance,
    script,
    council,
    requested,
    defaultModel,
    reasoningModel,
  }) {
    council.start = async (question, { researcher }) => ({
      tasks: [
        {
          agent: researcher,
          key: "own",
          task: `Own: ${question}`,
          model: reasoningModel,
          thinkingLevel: "off",
          maxTurns: 2,
          maxToolCalls: 3,
          maxRunCost: 6,
        },
        { agent: researcher, key: "own model", task: `Mixed: ${question}`, model: reasoningModel },
        { agent: researcher, key: "parent's", task: `Inherited: ${question}` },
      ],
    });
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      ...inAnyOrder({
        "Own: ": fauxAssistantMessage("One."),
        "Mixed: ": fauxAssistantMessage("Two."),
        "Inherited: ": fauxAssistantMessage("Three."),
      }),
      fauxAssistantMessage("Done."),
    ]);
    const { id } = await instance.createSession({ thinkingLevel: "low", maxTurns: 4, maxToolCalls: 5, maxRunCost: 9 });
    const session = instance.session(id);
    await session.submit({ text: "Which fruit?", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    const settings = await Promise.all(
      childrenOf(items, "c-1").map(async ({ sessionId }) => {
        const { tools: _tools, ...settings } = await instance.session(sessionId).settings();
        return settings;
      }),
    );
    assertEqual(
      settings,
      [
        { model: reasoningModel, thinkingLevel: "off", maxTurns: 2, maxToolCalls: 3, maxRunCost: 6 },
        { model: reasoningModel, thinkingLevel: "low", maxTurns: 4, maxToolCalls: 5, maxRunCost: 9 },
        { model: defaultModel, thinkingLevel: "low", maxTurns: 4, maxToolCalls: 5, maxRunCost: 9 },
      ],
      "what the child sessions run with",
    );
    assertEqual(
      requested
        .filter(({ modelId }) => modelId === reasoningModel.modelId)
        .map(({ reasoning = "off" }) => reasoning)
        .sort(),
      ["low", "off"],
      "the thinking levels of the requests to the tasks' model",
    );
  },

  async "ends a sub-agent whose answers its output refuses at its task's maxTurns, and finishes the call without its answer"({
    instance,
    script,
    council,
  }) {
    council.start = async (question, { skeptic }) => ({ tasks: [{ agent: skeptic, task: question, maxTurns: 2 }] });
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      callTool("answer", { guess: "Red ones." }, "a-1"),
      callTool("answer", { guess: "Ripe ones." }, "a-2"),
      fauxAssistantMessage("No answer."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "Which fruit?", requestId: "m1" });
    assertEqual(await session.wait(submissionId), { status: "answered", text: "No answer." }, "the parent's answer");
    assertEqual(
      council.finished.map(({ answers }) =>
        answers.map(({ text, isError, reason, code }) => ({ text, isError, reason, code })),
      ),
      [
        [
          {
            text: "The sub-agent ended without an answer (turn_limit: 2 turns).",
            isError: true,
            reason: "error",
            code: "turn_limit",
          },
        ],
      ],
      "what finish ran on",
    );
  },

  async "aborts the child sessions still at work when their call ends because the session lost its delegate"({
    instance,
    script,
    council,
    ran,
  }) {
    council.start = async (question, { researcher }) => ({
      tasks: ["first", "second"].map((key) => ({ agent: researcher, key, task: `${key}: ${question}` })),
    });
    const held = Promise.withResolvers<void>();
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      ...inAnyOrder({
        "first: Which?": async () => {
          await held.promise;
          return fauxAssistantMessage("Red ones.");
        },
        "second: Which?": callTool("wait", {}, "w-1"),
      }),
      fauxAssistantMessage("The council is gone."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Which fruit?", requestId: "m1" });
    const [, second] = childrenOf(await readUntil(session, showsChild), "c-1");
    await eventually(() => ran.length === 1, "the second sub-agent's call of wait");
    await session.configure({ tools: { remove: ["council"] } });
    held.resolve();
    assertEqual(runEndsOf(await readUntil(session, isRunEnd))[0]?.reason, "done", "the end of the parent's run");
    const items = await readUntil(instance.session(second!.sessionId), isRunEnd);
    assertEqual(runEndsOf(items)[0]?.reason, "aborted", "the end of the run of the sub-agent still at work");
    assertEqual(council.finished, [], "what finish ran on");
  },

  async "aborts every child session of a call with its parent's run, and never finishes the call"({
    instance,
    script,
    council,
    ran,
  }) {
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      ...inAnyOrder({
        "Apples: Which?": callTool("wait", {}, "w-1"),
        "Bananas: Which?": callTool("wait", {}, "w-2"),
        "Doubt: Which?": callTool("answer", { doubt: "All." }, "a-1"),
      }),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Which fruit?", requestId: "m1" });
    const children = childrenOf(await readUntil(session, showsChild), "c-1");
    await eventually(() => ran.length === 2, "both researchers' calls of wait");
    await session.abort();
    const ended = await readUntil(session, isRunEnd);
    assertEqual(eventOf(ended, "tool:end")?.status, "aborted", "the call's end");
    assertEqual(childrenOf(ended, "c-1"), children, "the children the call shows once the abort ended it");
    for (const { key, sessionId } of children.slice(0, 2)) {
      const items = await readUntil(instance.session(sessionId), isRunEnd);
      assertEqual(runEndsOf(items)[0]?.reason, "aborted", `the end of the run of ${key}`);
    }
    assertEqual(council.finished, [], "what finish ran on");
  },
};
