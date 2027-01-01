import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

import { InstanceClosedError, InvalidRequestError, SessionBusyError, SessionNotFoundError } from "../errors.ts";

import {
  fail,
  show,
  assertEqual,
  assertRejects,
  eventually,
  readToNow,
  readUntil,
  isRunEnd,
  runEnds,
  replayedEvents,
  typesOf,
  runEndsOf,
  inputsOf,
  foldItems,
  eventOf,
  callTool,
  PIXEL,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

const image = { type: "image", ...PIXEL };

/** Inputs to a busy session, `wait`, `maxTurns` and `continue`, and steers. */
export const inputsCases: Record<string, RuntimeCase> = {
  async "hands the model a message's images before its text, and its user event carries them"({
    instance,
    script,
    requests,
  }) {
    script([fauxAssistantMessage("A dot."), fauxAssistantMessage("Still a dot.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    // A field of the app's beside an image's own goes nowhere: not to the model, the log or a client.
    const marked = { ...PIXEL, internal: "review-marker" };
    await session.submit({ text: "What is this?", images: [marked, PIXEL], requestId: "m1" });
    await readUntil(session, isRunEnd);
    await session.submit({ text: "", images: [PIXEL], requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    const read = requests.map((messages) => messages.at(-1)?.content);
    assertEqual(read, [[image, image, { type: "text", text: "What is this?" }], [image]], "what the model read");
    const users = replayedEvents(items).flatMap((event) => (event.type === "user" ? [event] : []));
    assertEqual(
      users.map(({ text, images }) => ({ text, images })),
      [
        { text: "What is this?", images: [PIXEL, PIXEL] },
        { text: "", images: [PIXEL] },
      ],
      "the user events",
    );
    const view = foldItems(items);
    const first = view.items.find((item) => item.kind === "user");
    assertEqual(first?.kind === "user" ? first.images : undefined, [PIXEL, PIXEL], "the view's first message");
    assertEqual((await instance.listSessions())[0]?.title, "What is this?", "the session's title");
  },

  async "refuses images of a type no model takes, or not base64, and an ask with images, admitting nothing"({
    instance,
  }) {
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const refused: unknown[] = [
      [{ mimeType: "image/bmp", data: PIXEL.data }],
      [{ mimeType: "image/png", data: "not base64!" }],
      [{ mimeType: "image/png", data: "" }],
      PIXEL,
    ];
    for (const images of refused) {
      await assertRejects(
        // SAFETY: what a caller that does not typecheck may send.
        () => session.submit({ text: "Look", images: images as never, requestId: "m1" }),
        InvalidRequestError,
        `submit with images ${show(images)}`,
      );
    }
    const replyTo = { scope: instance.scope, sessionId: id, toolCallId: "ask-1", token: "t".repeat(32) };
    await assertRejects(
      () => session.submit({ text: "Look", images: [PIXEL], requestId: "m2", replyTo }),
      InvalidRequestError,
      "an ask with images",
    );
    assertEqual((await instance.listSessions())[0]?.title, undefined, "the session's title");
  },

  async "shows a message's details in its user event and in the queue, as submitted, and the model never reads them"({
    instance,
    script,
    lastMessages,
    release,
  }) {
    script([callTool("hold", {}, "hold-1"), fauxAssistantMessage("Held."), fauxAssistantMessage("Noted.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const details = { files: [{ name: "report.pdf", marker: "details-marker" }], pages: 3, draft: null };
    await session.submit({ text: "Read it", requestId: "m1", details });
    await readUntil(session, (event) => event.type === "tool:start");
    const queued = await session.submit({ text: "Then this", requestId: "m2", details: { order: 2 } });
    const waiting = await readUntil(session, (event) => event.type === "queue" && event.items.length === 1);
    assertEqual(
      waiting.flatMap(({ event }) => (event.type === "queue" ? [event.items] : [])).at(-1),
      [{ submissionId: queued.submissionId, text: "Then this", whenBusy: "queue", details: { order: 2 } }],
      "the queue",
    );
    release();
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      replayedEvents(items).flatMap((event) =>
        event.type === "user" ? [{ text: event.text, details: event.details }] : [],
      ),
      [
        { text: "Read it", details },
        { text: "Then this", details: { order: 2 } },
      ],
      "the user events",
    );
    const view = foldItems(items);
    const first = view.items.find((item) => item.kind === "user");
    assertEqual(first?.kind === "user" ? first.details : undefined, details, "the view's first message");
    if (lastMessages.some((message) => message.includes("details-marker") || message.includes("report.pdf"))) {
      fail(`the model read a message's details; it read ${show(lastMessages)}`);
    }
  },

  async "puts a message's context after its text in its request and every later one, and shows it to no client"({
    instance,
    script,
    release,
    requests,
  }) {
    script([
      callTool("hold", {}, "hold-1"),
      fauxAssistantMessage("Held."),
      fauxAssistantMessage("Noted."),
      fauxAssistantMessage("Still here."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { title } = await session.submit({ text: "Hold on", context: "SECRET: it is noon.", requestId: "m1" });
    assertEqual(title, "Hold on", "the session's title");
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({ text: "Hurry", context: "SECRET: one.", whenBusy: "steer", requestId: "m2" });
    await session.submit({ text: "Then this", images: [PIXEL], context: "SECRET: two.", requestId: "m3" });
    release();
    await readUntil(session, runEnds(2));
    await session.submit({ text: "Anything?", context: " ", requestId: "m4" });
    const items = await readUntil(session, runEnds(3));
    const inputs = (requests.at(-1) ?? []).flatMap((message) => (message.role === "user" ? [message.content] : []));
    const text = (value: string) => ({ type: "text", text: value });
    assertEqual(
      inputs,
      [
        [text("Hold on"), text("SECRET: it is noon.")],
        [text("Hurry"), text("SECRET: one.")],
        [{ type: "image", ...PIXEL }, text("Then this"), text("SECRET: two.")],
        "Anything?",
      ],
      "what the last request read of the inputs",
    );
    assertEqual(requests[0]?.at(-1)?.content, inputs[0], "what the first request read of its input");
    if (show([items, await instance.listSessions()]).includes("SECRET")) fail("a client was shown a message's context");
  },

  async "refuses a context that is not a string, and an ask's, admitting nothing"({ instance }) {
    const session = instance.session((await instance.createSession()).id);
    for (const value of [["It is noon."], 3, null]) {
      await assertRejects(
        // SAFETY: what a caller that does not typecheck may send.
        () => session.submit({ text: "Look", context: value as never, requestId: "m1" }),
        InvalidRequestError,
        `submit with context ${show(value)}`,
      );
    }
    const replyTo = { scope: instance.scope, sessionId: session.id, toolCallId: "ask-1", token: "t".repeat(32) };
    await assertRejects(
      () => session.submit({ text: "Look", context: "It is noon.", requestId: "m2", replyTo }),
      InvalidRequestError,
      "an ask with a context",
    );
    assertEqual((await instance.listSessions())[0]?.title, undefined, "the session's title");
  },

  async "refuses details or metadata that are not a JSON object, admitting nothing"({ instance }) {
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const refused: unknown[] = [
      [{ name: "a" }],
      "report.pdf",
      3,
      null,
      { pages: Number.NaN },
      { at: new Date(0) },
      { missing: undefined },
    ];
    for (const value of refused) {
      for (const field of ["details", "metadata"]) {
        await assertRejects(
          // SAFETY: what a caller that does not typecheck may send.
          () => session.submit({ text: "Look", [field]: value as never, requestId: "m1" }),
          InvalidRequestError,
          `submit with ${field} ${show(value)}`,
        );
      }
    }
    assertEqual((await instance.listSessions())[0]?.title, undefined, "the session's title");
  },

  async "refuses an input with whenBusy reject and a continue during a run, withdraws a queued input, and abort ends the run"({
    instance,
    script,
    ran,
  }) {
    script([callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    // With no run to stop, it stops no later one either.
    await session.abort();
    const running = await session.submit({ text: "Wait", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await assertRejects(
      () => session.submit({ text: "Now", requestId: "m2", whenBusy: "reject" }),
      SessionBusyError,
      "an input with whenBusy reject",
    );
    await assertRejects(() => session.continue({ requestId: "c1" }), SessionBusyError, "a continue");
    const { submissionId } = running;
    const details = { file: "a.png" };
    const metadata = { secret: true };
    const queued = await session.submit({ text: "Later", images: [PIXEL], details, metadata, requestId: "m3" });
    const input = { submissionId: queued.submissionId, text: "Later", whenBusy: "queue", details, images: [PIXEL] };
    assertEqual(await session.withdraw(queued.submissionId), { outcome: "withdrawn", input }, "the withdrawn input");
    assertEqual(await session.withdraw(queued.submissionId), { outcome: "settled" }, "an input withdrawn again");
    assertEqual(await session.withdraw(submissionId), { outcome: "already_placed" }, "the run's own input");
    await session.abort();
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "aborted", "the call's end");
    assertEqual(eventOf(items, "run:end")?.reason, "aborted", "the run's end");
    assertEqual(
      inputsOf(items).map(({ text }) => text),
      ["Wait"],
      "the inputs a run took",
    );
    assertEqual(ran, ["wait"], "what the tools ran");
  },

  async "hands back the inputs an abort takes from the queue, in order, once"({ instance, script }) {
    script([callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Wait", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const gone = await session.submit({ text: "Not now", requestId: "m2" });
    await session.withdraw(gone.submissionId);
    const details = { file: "a.png" };
    const metadata = { secret: true };
    const queued = await session.submit({ text: "Later", images: [PIXEL], details, metadata, requestId: "m3" });
    const steer = await session.submit({ text: "Faster", requestId: "m4", whenBusy: "steer" });
    assertEqual(
      await session.abort(),
      {
        withdrawn: [
          { submissionId: queued.submissionId, text: "Later", whenBusy: "queue", details, images: [PIXEL] },
          { submissionId: steer.submissionId, text: "Faster", whenBusy: "steer" },
        ],
      },
      "what the abort hands back",
    );
    assertEqual(await session.abort(), { withdrawn: [] }, "what a second abort hands back");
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
    const steer = await session.submit({ text: "Faster", requestId: "m4", whenBusy: "steer" });
    await session.abort();
    assertEqual(
      await session.wait(first.submissionId),
      { status: "unanswered", reason: "aborted", code: "aborted" },
      "the aborted run's input",
    );
    const never = { status: "unanswered", reason: "withdrawn" };
    assertEqual(await session.wait(withdrawn.submissionId), never, "the withdrawn input");
    assertEqual(await session.wait(dropped.submissionId), never, "the input dropped with the run");
    assertEqual(await session.wait(steer.submissionId), never, "the steer dropped with the run");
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

  async "refuses to wait for or withdraw a submission of another session or none with InvalidRequestError"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Hello there.")]);
    const first = instance.session((await instance.createSession()).id);
    const { submissionId } = await first.submit({ text: "Hi", requestId: "m1" });
    const other = instance.session((await instance.createSession()).id);
    for (const id of [submissionId, "999", "no-such-submission"]) {
      await assertRejects(() => other.wait(id), InvalidRequestError, `a wait for submission ${id}`);
      await assertRejects(() => other.withdraw(id), InvalidRequestError, `a withdraw of submission ${id}`);
    }
    assertEqual(await first.wait(submissionId), { status: "answered", text: "Hello there." }, "the outcome");
    assertEqual(await first.withdraw(submissionId), { outcome: "settled" }, "a withdraw once settled");
  },

  async "ends a run at maxTurns as turn_limit, which continue carries on from its results, and ends a continue after an answer as nothing_to_answer"({
    instance,
    script,
    lastMessages,
  }) {
    script([callTool("lookup", { key: "a" }, "call-1"), fauxAssistantMessage("Apples.")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "What is a?", requestId: "m1" });
    assertEqual(
      await session.wait(submissionId),
      { status: "unanswered", reason: "error", code: "turn_limit", error: "1 turn" },
      "the input's outcome",
    );
    const carryOn = () => session.continue({ requestId: "c1" });
    const [continued, together] = await Promise.all([carryOn(), carryOn()]);
    assertEqual(together, continued, "a continue sent twice at once");
    await readUntil(session, runEnds(2));
    assertEqual(await carryOn(), continued, "a retried continue");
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

  async "runs the run a submit's configure starts with what it names, which the session keeps after, and null puts back the defaults"({
    instance,
    agent,
    script,
    requested,
    defaultModel,
    reasoningModel,
  }) {
    script([fauxAssistantMessage("Thought."), fauxAssistantMessage("Again."), fauxAssistantMessage("Plain.")]);
    const { id } = await instance.createSession({ thinkingLevel: "low" });
    const session = instance.session(id);
    const configure = {
      model: reasoningModel,
      thinkingLevel: "high",
      maxTurns: 4,
      maxToolCalls: 6,
      maxRunCost: 0.25,
      tools: ["lookup"],
    } as const;
    const first = await session.submit({ text: "Think", requestId: "m1", configure });
    await readUntil(session, runEnds(1));
    assertEqual(
      await session.submit({ text: "Think", requestId: "m1", configure: { tools: ["unknown"] } }),
      first,
      "a retried submit, whose configure is refused now",
    );
    assertEqual(await session.settings(), configure, "the settings after the input's run");
    await session.submit({ text: "Again", requestId: "m2" });
    await readUntil(session, runEnds(2));
    assertEqual(
      requested,
      [
        { modelId: reasoningModel.modelId, reasoning: "high" },
        { modelId: reasoningModel.modelId, reasoning: "high" },
      ],
      "the model requests",
    );
    const defaults = {
      model: null,
      thinkingLevel: null,
      maxTurns: null,
      maxToolCalls: null,
      maxRunCost: null,
      tools: null,
    };
    await session.submit({ text: "Plain", requestId: "m3", configure: defaults });
    await readUntil(session, runEnds(3));
    assertEqual(
      await session.settings(),
      { model: defaultModel, thinkingLevel: "off", tools: agent.tools.map((tool) => tool.name) },
      "the settings after null",
    );
    assertEqual(requested.at(-1), { modelId: defaultModel.modelId }, "the request after null");
  },

  async "keeps the run going on with what it runs with, and changes it for the run that takes a queued input's configure"({
    instance,
    script,
    release,
    requested,
    defaultModel,
    reasoningModel,
  }) {
    script([callTool("hold", {}, "h-1"), fauxAssistantMessage("Held."), fauxAssistantMessage("Thought.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Hold", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const configure = { model: reasoningModel, thinkingLevel: "high" } as const;
    await session.submit({ text: "Think", requestId: "m2", configure });
    assertEqual((await session.settings()).model, defaultModel, "the model while the input waits");
    release();
    await readUntil(session, runEnds(2));
    assertEqual(
      requested.map(({ modelId }) => modelId),
      [defaultModel.modelId, defaultModel.modelId, reasoningModel.modelId],
      "the models of the requests",
    );
    assertEqual(requested.at(-1)?.reasoning, "high", "the thinking level of the queued input's run");
    const { model, thinkingLevel } = await session.settings();
    assertEqual({ model, thinkingLevel }, configure, "the settings after the input's run");
  },

  async "applies each queued input's configure in the run that takes it, and none in a run an input before it starts"({
    instance,
    script,
    release,
    requested,
    defaultModel,
    reasoningModel,
  }) {
    script([
      callTool("hold", {}, "h-1"),
      fauxAssistantMessage("Held."),
      fauxAssistantMessage("B."),
      fauxAssistantMessage("C."),
      fauxAssistantMessage("D."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Hold", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({ text: "B", requestId: "m2" });
    await session.submit({ text: "C", requestId: "m3", configure: { model: reasoningModel, thinkingLevel: "low" } });
    await session.submit({ text: "D", requestId: "m4", configure: { thinkingLevel: "high" } });
    release();
    await readUntil(session, runEnds(4));
    assertEqual(
      requested,
      [
        { modelId: defaultModel.modelId },
        { modelId: defaultModel.modelId },
        { modelId: defaultModel.modelId },
        { modelId: reasoningModel.modelId, reasoning: "low" },
        { modelId: reasoningModel.modelId, reasoning: "high" },
      ],
      "the model requests of the four runs",
    );
  },

  async "changes nothing for a configure of an input withdrawn before a run took it"({
    instance,
    agent,
    script,
    release,
    requested,
    defaultModel,
  }) {
    script([callTool("hold", {}, "h-1"), fauxAssistantMessage("Held."), fauxAssistantMessage("Plain.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Hold", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const withdrawn = await session.submit({
      text: "Think",
      requestId: "m2",
      configure: { maxTurns: 2, tools: ["lookup"] },
    });
    assertEqual((await session.withdraw(withdrawn.submissionId)).outcome, "withdrawn", "the withdrawal");
    await session.submit({ text: "Plain", requestId: "m3" });
    release();
    await readUntil(session, runEnds(2));
    assertEqual(requested.at(-1)?.modelId, defaultModel.modelId, "the model of the next run");
    const { maxTurns, tools } = await session.settings();
    assertEqual(
      { maxTurns, tools },
      { tools: agent.tools.map((tool) => tool.name) },
      "the settings after the next run",
    );
  },

  async "runs the run a continue's configure starts with what it names"({
    instance,
    script,
    requested,
    reasoningModel,
  }) {
    script([callTool("lookup", { key: "a" }, "call-1"), fauxAssistantMessage("Apples.")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "What is a?", requestId: "m1" });
    await readUntil(session, runEnds(1));
    await session.continue({ requestId: "c1", configure: { model: reasoningModel, thinkingLevel: "medium" } });
    const items = await readUntil(session, runEnds(2));
    assertEqual(runEndsOf(items).at(-1), { type: "run:end", reason: "done" }, "the continued run's end");
    assertEqual(requested.at(-1), { modelId: reasoningModel.modelId, reasoning: "medium" }, "the continued request");
  },

  async "applies the configure of an input a failed run left waiting in the run a continue starts, before the continue's own"({
    instance,
    script,
    release,
    requested,
    reasoningModel,
  }) {
    script([callTool("hold", {}, "hold-1"), fauxAssistantMessage("Noted.")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Go", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    const configure = { model: reasoningModel, thinkingLevel: "low", maxTurns: 2 } as const;
    await session.submit({ text: "And note it", requestId: "m2", configure });
    release();
    assertEqual(runEndsOf(await readUntil(session, runEnds(1))).at(-1)?.code, "turn_limit", "the first run's end");
    assertEqual((await session.settings()).maxTurns, 1, "the turn limit while the input waits");
    await session.continue({ requestId: "c1", configure: { thinkingLevel: "high" } });
    await readUntil(session, runEnds(2));
    assertEqual(requested.at(-1), { modelId: reasoningModel.modelId, reasoning: "high" }, "the continued request");
    const { model, thinkingLevel, maxTurns } = await session.settings();
    assertEqual(
      { model, thinkingLevel, maxTurns },
      { model: reasoningModel, thinkingLevel: "high", maxTurns: 2 },
      "the settings after the continued run",
    );
  },

  async "refuses the configure of a steer and of an ask, and one configure refuses, admitting nothing"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Noted.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const configure = { thinkingLevel: "high" } as const;
    await assertRejects(
      () => session.submit({ text: "Steer", requestId: "s1", whenBusy: "steer", configure }),
      InvalidRequestError,
      "a steer's configure",
    );
    const replyTo = { scope: instance.scope, sessionId: id, toolCallId: "t-1", token: "token" };
    await assertRejects(
      () => session.submit({ text: "Ask", requestId: "a1", replyTo, configure }),
      InvalidRequestError,
      "an ask's configure",
    );
    await assertRejects(
      () => session.submit({ text: "Tools", requestId: "t1", configure: { tools: ["unknown"] } }),
      TypeError,
      "a configure naming a tool the agent lacks",
    );
    await assertRejects(
      () => session.submit({ text: "Turns", requestId: "t2", configure: { maxTurns: 0 } }),
      RangeError,
      "a configure with maxTurns 0",
    );
    await assertRejects(
      () => session.continue({ requestId: "c1", configure: { maxTurns: 1.5 } }),
      RangeError,
      "a continue's configure with maxTurns 1.5",
    );
    assertEqual((await instance.listSessions())[0]?.title, undefined, "the session's title");
    assertEqual((await session.settings()).thinkingLevel, "off", "the session's thinking level");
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

  async "starts a run with a steer when none goes on, and the next run with the queued input and the steer an answer left"({
    instance,
    script,
    lastMessages,
  }) {
    const answering = Promise.withResolvers<void>();
    script([
      fauxAssistantMessage("Hello."),
      async () => {
        await answering.promise;
        return fauxAssistantMessage("First.");
      },
      fauxAssistantMessage("Both."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Hi", requestId: "m1", whenBusy: "steer" });
    await readUntil(session, runEnds(1));
    await session.submit({ text: "A", requestId: "m2" });
    await eventually(() => lastMessages.length === 2, "the second run's request");
    await session.submit({ text: "Then this", requestId: "m3" });
    await session.submit({ text: "And this", requestId: "m4", whenBusy: "steer" });
    answering.resolve();
    const items = await readUntil(session, runEnds(3));
    assertEqual(
      inputsOf(items),
      ["Hi", "A", "Then this", "And this"].map((text) => ({ text, steer: undefined })),
      "the inputs the runs took",
    );
    assertEqual(
      typesOf(items).slice(-5),
      ["run:start", "user", "user", "assistant:end", "run:end"],
      "the last run's events",
    );
    const view = foldItems(items);
    for (const [index, { cursor, event }] of items.entries()) {
      const read = [...items.slice(0, index + 1), ...(await readToNow(session, cursor))];
      assertEqual(foldItems(read), view, `the view resumed after ${event.type}`);
    }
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
      foldItems(first).queued?.map((input) => input.text),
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
};
