import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { foldEvents } from "@chia1104/motoko-wire";

import { ApprovalNotPendingError, InvalidRequestError, SessionNotFoundError, SessionOwnedError } from "../errors.ts";

import {
  fail,
  show,
  assertEqual,
  assertRejects,
  readUntil,
  readToNow,
  isRunEnd,
  typesOf,
  runEndsOf,
  inputsOf,
  eventOf,
  showsChild,
  childOf,
  callTool,
  PIXEL,
  runEnds,
  replayedEvents,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

/** Tool calls: their results, the approval gate, a round's order, and delegates. */
export const toolsCases: Record<string, RuntimeCase> = {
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

  async "hands the model a tool result's images after its text, while clients see its details"({
    instance,
    script,
    ran,
    lastMessages,
  }) {
    script([callTool("snapshot", {}, "s-1"), fauxAssistantMessage("I see a dot.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Look at the screen", requestId: "m1" });
    const items = await readUntil(instance.session(id), isRunEnd);
    assertEqual(ran, ["snapshot"], "what the tools ran");
    const result = JSON.parse(lastMessages.at(-1) ?? "null") as { role?: string; content?: unknown } | null;
    assertEqual(result?.role, "toolResult", "the last message the model read");
    assertEqual(
      result?.content,
      [
        { type: "text", text: "snapshot taken" },
        { type: "image", ...PIXEL },
      ],
      "the result the model read",
    );
    const end = eventOf(items, "tool:end");
    assertEqual(
      { status: end?.status, details: end?.details },
      { status: "ok", details: { taken: true } },
      "the call's end",
    );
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

  async "keeps a declined call from running and hands the model the decline with the operator's comment"({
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
    assertDeclined(lastMessages, "This call was declined: Keep the apples.");
  },

  async "hands the model the bare decline for a call declined with a blank comment"({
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
    await session.approve([{ toolCallId: "rm-1", approved: false, comment: "  " }]);
    await readUntil(session, isRunEnd);
    assertEqual(ran, [], "what the tools ran");
    assertDeclined(lastMessages, "This call was declined.");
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

  async "gates the calls of the tiers an input's requiresApproval adds in the run that takes it, whatever the session's rule, and no later run's"({
    instance,
    script,
    ran,
  }) {
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      fauxAssistantMessage("Apples."),
      callTool("lookup", { key: "b" }, "look-2"),
      fauxAssistantMessage("Bananas."),
    ]);
    const { id } = await instance.createSession({ requiresApproval: [] });
    const session = instance.session(id);
    await session.submit({ text: "Look up a", requestId: "m1", requiresApproval: { add: ["read"] } });
    const asked = await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(
      eventOf(asked, "approval:request"),
      { type: "approval:request", toolCallId: "look-1", toolName: "lookup", tier: "read", args: { key: "a" } },
      "the question",
    );
    assertEqual(ran, [], "what ran before the decision");
    await session.approve([{ toolCallId: "look-1", approved: true }]);
    await readUntil(session, isRunEnd);
    await session.submit({ text: "Look up b", requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      replayedEvents(items).flatMap((event) => (event.type === "approval:request" ? [event.toolCallId] : [])),
      ["look-1"],
      "the calls that waited",
    );
    assertEqual(ran, ["lookup a", "lookup b"], "what the tools ran");
    assertEqual((await session.settings()).requiresApproval, [], "the session's rule");
  },

  async "gates the rounds after a steer with requiresApproval joins its run, and none before"({
    instance,
    script,
    release,
    ran,
  }) {
    script([
      callTool("hold", {}, "hold-1"),
      callTool("lookup", { key: "a" }, "look-1"),
      fauxAssistantMessage("Apples."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Hold on", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({
      text: "Look up a",
      requestId: "m2",
      whenBusy: "steer",
      requiresApproval: { add: ["read"] },
    });
    release();
    const asked = await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(eventOf(asked, "approval:request")?.toolCallId, "look-1", "the call that waits");
    assertEqual(ran, ["hold"], "what ran before the decision");
    await session.approve([{ toolCallId: "look-1", approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      inputsOf(items),
      [
        { text: "Hold on", steer: undefined },
        { text: "Look up a", steer: true },
      ],
      "the run's inputs",
    );
    assertEqual(ran, ["hold", "lookup a"], "what the tools ran");
  },

  async "gates the run a queued input with requiresApproval starts, and not the run it waits behind"({
    instance,
    script,
    release,
    ran,
  }) {
    script([
      callTool("hold", {}, "hold-1"),
      callTool("lookup", { key: "a" }, "look-1"),
      fauxAssistantMessage("Apples."),
      callTool("lookup", { key: "b" }, "look-2"),
      fauxAssistantMessage("Bananas."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Hold on, then look up a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({ text: "Look up b", requestId: "m2", requiresApproval: { add: ["read"] } });
    release();
    const asked = await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(eventOf(asked, "approval:request")?.toolCallId, "look-2", "the call that waits");
    assertEqual(ran, ["hold", "lookup a"], "what ran before the decision");
    await session.approve([{ toolCallId: "look-2", approved: true }]);
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      replayedEvents(items).flatMap((event) => (event.type === "approval:request" ? [event.toolCallId] : [])),
      ["look-2"],
      "the calls that waited",
    );
    assertEqual(ran, ["hold", "lookup a", "lookup b"], "what the tools ran");
  },

  async "gates a continue's run as it gated the run it carries on, whose input came with requiresApproval"({
    instance,
    script,
    ran,
  }) {
    script([callTool("lookup", { key: "a" }, "look-1"), callTool("lookup", { key: "b" }, "look-2")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Look up a and b", requestId: "m1", requiresApproval: { add: ["read"] } });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.approve([{ toolCallId: "look-1", approved: true }]);
    assertEqual(eventOf(await readUntil(session, isRunEnd), "run:end")?.code, "turn_limit", "the first run's end");
    await session.continue({ requestId: "c1" });
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "look-2");
    assertEqual(ran, ["lookup a"], "what ran before the second decision");
    await session.approve([{ toolCallId: "look-2", approved: true }]);
    await readUntil(session, runEnds(2));
    assertEqual(ran, ["lookup a", "lookup b"], "what the tools ran");
  },

  async "gates the run a continue with requiresApproval starts, and a continue of that run, but no later run"({
    instance,
    script,
    ran,
  }) {
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("lookup", { key: "b" }, "look-2"),
      callTool("lookup", { key: "c" }, "look-3"),
      callTool("lookup", { key: "d" }, "look-4"),
    ]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Look up a, b, c and d", requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual(ran, ["lookup a"], "what ran before the continue");
    await session.continue({ requestId: "c1", requiresApproval: { add: ["read"] } });
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "look-2");
    await session.approve([{ toolCallId: "look-2", approved: true }]);
    await readUntil(session, runEnds(2));
    await session.continue({ requestId: "c2" });
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "look-3");
    assertEqual(ran, ["lookup a", "lookup b"], "what ran before the third call's decision");
    await session.approve([{ toolCallId: "look-3", approved: true }]);
    await readUntil(session, runEnds(3));
    await session.submit({ text: "Look up d", requestId: "m2" });
    const items = await readUntil(session, runEnds(4));
    assertEqual(
      replayedEvents(items).flatMap((event) => (event.type === "approval:request" ? [event.toolCallId] : [])),
      ["look-2", "look-3"],
      "the calls that waited",
    );
    assertEqual(ran, ["lookup a", "lookup b", "lookup c", "lookup d"], "what the tools ran");
  },

  async "gates the run a continue with requiresApproval starts at the inputs a failed run left waiting"({
    instance,
    script,
    release,
    ran,
  }) {
    script([callTool("hold", {}, "hold-1"), callTool("lookup", { key: "a" }, "look-1")]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Hold on", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({ text: "Look up a", requestId: "m2" });
    release();
    await readUntil(session, runEnds(1));
    await session.continue({ requestId: "c1", requiresApproval: { add: ["read"] } });
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "look-1");
    assertEqual(ran, ["hold"], "what ran before the decision");
    await session.approve([{ toolCallId: "look-1", approved: true }]);
    await readUntil(session, runEnds(2));
    assertEqual(ran, ["hold", "lookup a"], "what the tools ran");
  },

  async "refuses a requiresApproval that is not { add } of the agent's tiers, admitting nothing"({ instance }) {
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const refused: unknown[] = [
      ["read"],
      { add: ["read"], remove: ["write"] },
      { add: "read" },
      { add: [1] },
      { add: ["admin"] },
      {},
      null,
    ];
    for (const rule of refused) {
      await assertRejects(
        // SAFETY: what a caller that does not typecheck may send.
        () => session.submit({ text: "Look", requestId: "m1", requiresApproval: rule as never }),
        InvalidRequestError,
        `submit with requiresApproval ${show(rule)}`,
      );
    }
    assertEqual((await instance.listSessions())[0]?.title, undefined, "the session's title");
  },

  async "refuses a continue's requiresApproval that is not { add } of the agent's tiers, admitting nothing"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Hello.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait((await session.submit({ text: "Hi", requestId: "m1" })).submissionId);
    for (const rule of [["read"], { add: ["read"], remove: ["write"] }, { add: [1] }, { add: ["admin"] }, null]) {
      await assertRejects(
        // SAFETY: what a caller that does not typecheck may send.
        () => session.continue({ requestId: "c1", requiresApproval: rule as never }),
        InvalidRequestError,
        `continue with requiresApproval ${show(rule)}`,
      );
    }
    // None of them took the continue's requestId, so this one starts a run.
    await session.wait((await session.continue({ requestId: "c1" })).submissionId);
    assertEqual(
      runEndsOf(await readUntil(session, runEnds(2))).map((event) => event.code),
      [undefined, "nothing_to_answer"],
      "the runs' ends",
    );
  },

  async "tells a call's tool who approved it: the operator, autoApprove, or no one for a call that waited for none"({
    instance,
    script,
    approvals,
    autoApprove,
  }) {
    autoApprove(({ toolCallId }) => toolCallId === "auto-1");
    script([
      callTool("remove", { key: "a" }, "op-1"),
      callTool("remove", { key: "b" }, "auto-1"),
      callTool("lookup", { key: "c" }, "read-1"),
      fauxAssistantMessage("Done."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Tidy up", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.approve([{ toolCallId: "op-1", approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(
      approvals,
      [
        { toolCallId: "op-1", approvedBy: "operator" },
        { toolCallId: "auto-1", approvedBy: "auto" },
        { toolCallId: "read-1" },
      ],
      "who approved each call, as its tool read it",
    );
  },

  async "tells a call that reuses an approved call's id, and waits for no decision, that no one approved it"({
    instance,
    script,
    approvals,
  }) {
    // Some providers give the calls of every turn the same ids.
    script([
      callTool("remove", { key: "a" }, "call-0"),
      fauxAssistantMessage("Removed a."),
      callTool("remove", { key: "b" }, "call-0"),
      fauxAssistantMessage("Removed b."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.approve([{ toolCallId: "call-0", approved: true }]);
    await readUntil(session, isRunEnd);
    await session.configure({ requiresApproval: [] });
    await session.submit({ text: "Remove b", requestId: "m2" });
    await readUntil(session, runEnds(2));
    assertEqual(
      approvals,
      [{ toolCallId: "call-0", approvedBy: "operator" }, { toolCallId: "call-0" }],
      "who approved each call, as its tool read it",
    );
  },

  async "runs a call the app's autoApprove lets run without asking an operator, and shows its decision as auto"({
    instance,
    script,
    ran,
    checked,
    autoApprove,
  }) {
    autoApprove(({ toolName, args }) => toolName === "remove" && args.key === "a");
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession({ metadata: { mode: "auto" } });
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    const live = await readUntil(session, isRunEnd);
    const replayed = await readUntil(session, isRunEnd);
    for (const [items, what] of [
      [live, "live"],
      [replayed, "replayed"],
    ] as const) {
      assertEqual(eventOf(items, "approval:request"), undefined, `the question, ${what}`);
      assertEqual(
        eventOf(items, "approval:resolved"),
        { type: "approval:resolved", toolCallId: "rm-1", approved: true, auto: true },
        `the decision, ${what}`,
      );
    }
    const view = foldEvents(replayed.map((item) => item.event));
    const call = view.items.find((item) => item.kind === "tool");
    assertEqual(call?.kind === "tool" ? call.approval : undefined, { approved: true, auto: true }, "the view's call");
    assertEqual(ran, ["remove a"], "what the tools ran");
    assertEqual(
      checked.map(({ signal: _signal, ...call }) => call),
      [
        {
          scope: instance.scope,
          sessionId: id,
          metadata: { mode: "auto" },
          toolCallId: "rm-1",
          toolName: "remove",
          tier: "write",
          args: { key: "a" },
        },
      ],
      "what autoApprove was asked about",
    );
  },

  async "asks an operator about a call autoApprove declines or throws for, and asks autoApprove nothing of a call no rule gates"({
    instance,
    script,
    ran,
    checked,
    autoApprove,
  }) {
    autoApprove(({ args }) => {
      if (args.key === "boom") throw new Error("The check failed");
      return false;
    });
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("remove", { key: "b" }, "rm-1"),
      callTool("remove", { key: "boom" }, "rm-2"),
      fauxAssistantMessage("Done."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Look up a, then remove b and boom", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "rm-1");
    await session.approve([{ toolCallId: "rm-1", approved: true }]);
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "rm-2");
    await session.approve([{ toolCallId: "rm-2", approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      replayedEvents(items).flatMap((event) =>
        event.type === "approval:resolved" ? [{ toolCallId: event.toolCallId, auto: event.auto }] : [],
      ),
      [
        { toolCallId: "rm-1", auto: undefined },
        { toolCallId: "rm-2", auto: undefined },
      ],
      "the decisions",
    );
    assertEqual(
      checked.map(({ toolCallId }) => toolCallId),
      ["rm-1", "rm-2"],
      "the calls autoApprove was asked about",
    );
    assertEqual(ran, ["lookup a", "remove b", "remove boom"], "what the tools ran");
  },

  async "asks autoApprove nothing of a call an input's requiresApproval gates, which waits for an operator"({
    instance,
    script,
    ran,
    checked,
    autoApprove,
  }) {
    autoApprove(() => true);
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1", requiresApproval: { add: ["write"] } });
    const asked = await readUntil(session, (event) => event.type === "approval:request");
    assertEqual(eventOf(asked, "approval:request")?.toolCallId, "rm-1", "the call that waits");
    assertEqual(ran, [], "what ran before the decision");
    await session.approve([{ toolCallId: "rm-1", approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "approval:resolved")?.auto, undefined, "the decision");
    assertEqual(checked, [], "the calls autoApprove was asked about");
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
      event.type === "tool:end" ? [(event.details as { sessionId: string }).sessionId] : [],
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
    // The call's end keeps its details, so a reader that comes after the abort still finds the child.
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
    assertEqual(
      foldEvents((await readToNow(session)).map((item) => item.event)).status,
      "running",
      "the parent's own view",
    );
    assertEqual((await session.rename("Research")).status, "awaiting_approval", "the renamed parent's status");
    await child.approve([{ toolCallId: "r-1", approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(
      (await instance.listSessions()).map((info) => info.status),
      ["idle"],
      "the listed status once the run ended",
    );
  },
};

/** Asserts that the model's last request ended with the declined call's error result, reading `text`. */
function assertDeclined(lastMessages: readonly string[], text: string): void {
  // SAFETY: the harness keeps each request's last message as its JSON.
  const message = JSON.parse(lastMessages.at(-1) ?? "null") as {
    readonly role?: string;
    readonly isError?: boolean;
    readonly content?: unknown;
  } | null;
  assertEqual(
    { role: message?.role, isError: message?.isError, content: message?.content },
    { role: "toolResult", isError: true, content: [{ type: "text", text }] },
    "what the model read of the declined call",
  );
}
