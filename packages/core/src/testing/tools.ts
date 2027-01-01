import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import * as z from "zod";

import type { StreamItem } from "@chia1104/motoko-wire";

import { ApprovalNotPendingError, InvalidRequestError } from "../errors.ts";
import { modelCallId } from "../history.ts";
import type { JsonValue } from "../json.ts";
import { validated } from "../schema.ts";
import type { MotokoSession } from "../session.ts";
import { RUN_COST_LIMIT_TEXT, toolCallLimitText } from "../settings.ts";
import { defineTool } from "../tool.ts";
import type { ToolSpec } from "../tool.ts";

import {
  fail,
  show,
  assertEqual,
  asksAbout,
  assertRejects,
  readUntil,
  readToNow,
  eventually,
  callId,
  isRunEnd,
  typesOf,
  runEndsOf,
  inputsOf,
  foldItems,
  eventOf,
  callTool,
  PIXEL,
  runEnds,
  replayedEvents,
  shownErrors,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

const noteKey = z.object({ key: z.string().refine((key) => key !== "", "Name a note") });

/** Tool calls: their results, the approval gate, and a round's order. */
export const toolsCases: Record<string, RuntimeCase> = {
  async "ends a call of a tool the session removed with an error, without running it"({ instance, script, ran }) {
    script([callTool("remove", { key: "a" }, "call-1"), fauxAssistantMessage("I may not delete it.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Delete a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.configure({ tools: { remove: ["remove"] } });
    await session.approve([{ toolCallId: await callId(session, "call-1"), approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the call's end");
    assertEqual(shownErrors(items), ["The tool is not available."], "what a client reads of the call's error");
    assertEqual(ran, [], "what the tools ran");
    assertEqual(runEndsOf(items).at(-1)?.reason, "done", "the run's end");
  },

  async "runs a tool call and hands its result to the model"({ instance, script, ran, lastMessages }) {
    script([callTool("lookup", { key: "a" }, "call-1"), fauxAssistantMessage("Apples.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is a?", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      typesOf(items),
      ["run:start", "user", "assistant:end", "tool:start", "tool:end", "assistant:end", "run:end"],
      "the run's events",
    );
    assertEqual(
      eventOf(items, "tool:start"),
      {
        type: "tool:start",
        toolCallId: await callId(session, "call-1"),
        toolName: "lookup",
        label: "Look up",
        tier: "read",
        args: { key: "a" },
      },
      "the call's start",
    );
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
    assertEqual(ran, ["lookup a"], "what the tools ran");
    if (!lastMessages.at(-1)?.includes("note a: apples"))
      fail(`the model never read the result; it read ${show(lastMessages)}`);
  },

  async "hands the model a tool result's images after its text, while clients see its details"({
    instance,
    script,
    ran,
    requests,
  }) {
    script([callTool("snapshot", {}, "s-1"), fauxAssistantMessage("I see a dot.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Look at the screen", requestId: "m1" });
    const items = await readUntil(instance.session(id), isRunEnd);
    assertEqual(ran, ["snapshot"], "what the tools ran");
    assertEqual(
      resultRead(requests).content,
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

  async "ends a call whose tool gives isError with an error the model reads, and keeps its images and details"({
    script,
    requests,
    deployed,
    reopen,
  }) {
    const scan = defineTool({
      name: "scan",
      description: "Scan the notes",
      tier: "read",
      parameters: z.object({}),
      execute: async () => ({ text: "Half a scan.", isError: true, images: [PIXEL], details: { scanned: 2 } }),
    });
    const { instance } = await reopen([deployed({ add: [scan] })]);
    script([callTool("scan", {}, "sc-1"), fauxAssistantMessage("It failed halfway.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Scan the notes", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      eventOf(items, "tool:end"),
      {
        type: "tool:end",
        toolCallId: await callId(session, "sc-1"),
        toolName: "scan",
        status: "error",
        error: "Half a scan.",
        details: { scanned: 2 },
      },
      "the call's end",
    );
    assertEqual(
      resultRead(requests),
      {
        isError: true,
        content: [
          { type: "text", text: "Half a scan." },
          { type: "image", ...PIXEL },
        ],
      },
      "the result the model read",
    );
  },

  async "asks no operator about a call its tool's check ends: a throw refuses it, and a result answers it, and neither runs it"({
    script,
    ran,
    deployed,
    reopen,
    lastMessages,
  }) {
    const { instance } = await reopen([
      deployed({
        add: [
          checkedTool(ran, async ({ key }) => {
            if (key === "gone") throw new Error("There is no note gone.");
            return key === "old" ? { text: "Archived already.", details: { archived: true } } : undefined;
          }),
        ],
      }),
    ]);
    script([
      callTool("archive", { key: "gone" }, "ar-1"),
      callTool("archive", { key: "old" }, "ar-2"),
      fauxAssistantMessage("Done."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Archive gone and old", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    const ends = items.flatMap(({ event }) => (event.type === "tool:end" ? [event] : []));
    assertEqual(typesOf(items).includes("approval:request"), false, "whether an operator was asked");
    assertEqual(
      ends.map(({ toolCallId, status, error, details }) => ({ toolCallId, status, error, details })),
      [
        { toolCallId: await callId(session, "ar-1"), status: "error", error: "There is no note gone." },
        { toolCallId: await callId(session, "ar-2"), status: "ok", details: { archived: true } },
      ],
      "the calls' ends",
    );
    if (lastMessages.at(-1)?.includes("Archived already.") !== true) fail("the model never read the answer");
    assertEqual(ran, ["check gone", "check old"], "what the tool ran");
  },

  async "checks a call once before its question, and runs it once approved, also after a restart in between"({
    script,
    ran,
    deployed,
    reopen,
  }) {
    const agents = [deployed({ add: [checkedTool(ran, async () => undefined)] })];
    const { instance } = await reopen(agents);
    script([callTool("archive", { key: "a" }, "ar-1"), fauxAssistantMessage("Archived.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Archive a", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "approval:request");
    assertEqual(ran, ["check a"], "what ran before the decision");
    const session = (await reopen(agents)).instance.session(id);
    await session.approve([{ toolCallId: await callId(session, "ar-1"), approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(ran, ["check a", "archive a"], "what the tool ran");
  },

  async "checks a call that waited for its decision before a deploy gave its tool a check, once, before it runs"({
    script,
    ran,
    deployed,
    reopen,
  }) {
    const { check: _check, ...unchecked } = checkedTool(ran, async () => undefined);
    const { instance } = await reopen([deployed({ add: [unchecked] })]);
    script([callTool("archive", { key: "a" }, "ar-1"), fauxAssistantMessage("Archived.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Archive a", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "approval:request");
    assertEqual(ran, [], "what ran before the deploy");
    const checking = deployed({ add: [checkedTool(ran, async () => undefined)] });
    const session = (await reopen([checking])).instance.session(id);
    await session.approve([{ toolCallId: await callId(session, "ar-1"), approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(ran, ["check a", "archive a"], "what the tool ran");
  },

  async "checks a call that waits for no approval, then runs it"({ script, ran, deployed, reopen }) {
    const { instance } = await reopen([deployed({ add: [checkedTool(ran, async () => undefined)] })]);
    script([callTool("archive", { key: "a" }, "ar-1"), fauxAssistantMessage("Archived.")]);
    const session = instance.session((await instance.createSession({ requiresApproval: [] })).id);
    await session.submit({ text: "Archive a", requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual(ran, ["check a", "archive a"], "what the tool ran");
  },

  async "asks no operator about a call whose arguments its tool's parameters refuse, and never checks it"({
    script,
    ran,
    deployed,
    reopen,
    lastMessages,
  }) {
    const { instance } = await reopen([deployed({ add: [checkedTool(ran, async () => undefined)] })]);
    script([
      // One the JSON Schema refuses, one that only the schema's own validation does, and one of a tool with no check.
      callTool("archive", {}, "ar-1"),
      callTool("archive", { key: "" }, "ar-2"),
      callTool("remove", {}, "rm-1"),
      fauxAssistantMessage("I give up."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Archive it", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(typesOf(items).includes("approval:request"), false, "whether an operator was asked");
    assertEqual(
      items.flatMap(({ event }) => (event.type === "tool:end" ? [event.status] : [])),
      ["error", "error", "error"],
      "the calls' ends",
    );
    if (!lastMessages.some((message) => message.includes("Name a note"))) fail("the model never read why");
    const refusal = validated(noteKey, { key: "" });
    assertEqual(
      items.flatMap(({ event }) =>
        event.type === "tool:end" && modelCallId(event.toolCallId) === "ar-2" ? [event.error] : [],
      ),
      [refusal.success ? undefined : refusal.error],
      "why the parameters' own validation refused the call",
    );
    assertEqual(ran, [], "what the tools ran");
  },

  async "ends a call whose arguments the model wrote were no JSON object with an error, without running it"({
    instance,
    script,
    ran,
    lastMessages,
  }) {
    // What pi-ai gives for such a call: `{}`, which a tool of no required parameter would take, and why.
    const cutOff = {
      ...fauxToolCall("snapshot", {}, { id: "s-1" }),
      argumentsError: 'Unterminated string: {"of":"scr',
    };
    script([fauxAssistantMessage(cutOff, { stopReason: "toolUse" }), fauxAssistantMessage("I could not look.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Look at the screen", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the call's end");
    assertEqual(ran, [], "what the tools ran");
    if (!lastMessages.at(-1)?.includes("Unterminated string")) fail("the model never read what was wrong");
  },

  async "gives each call a requestId of its own, also a later call the model gave an earlier call's id"({
    instance,
    script,
    requestIds,
  }) {
    script([
      callTool("lookup", { key: "a" }, "call-0"),
      callTool("lookup", { key: "a" }, "call-0"),
      fauxAssistantMessage("Apples."),
      callTool("lookup", { key: "a" }, "call-0"),
      fauxAssistantMessage("Apples."),
    ]);
    for (const requestId of ["m1", "m2"]) {
      const session = instance.session((await instance.createSession()).id);
      await session.wait((await session.submit({ text: "What is a?", requestId })).submissionId);
    }
    assertEqual(requestIds.length, 3, "the calls that ran");
    assertEqual(new Set(requestIds).size, 3, `the request IDs that differ, of ${show(requestIds)}`);
  },

  async "parks a gated call until it is approved, then runs it once"({ instance, script, ran }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    const asked = await readUntil(session, (event) => event.type === "approval:request");
    const toolCallId = await callId(session, "rm-1");
    assertEqual(
      eventOf(asked, "approval:request"),
      { type: "approval:request", toolCallId, toolName: "remove", tier: "write", args: { key: "a" } },
      "the question",
    );
    assertEqual(ran, [], "what ran before the decision");
    assertEqual(
      await session.approve([{ toolCallId, approved: true }]),
      [{ toolCallId, outcome: "applied" }],
      "the decision",
    );
    assertEqual(
      await session.approve([{ toolCallId, approved: false }]),
      [{ toolCallId, outcome: "already_decided" }],
      "a second decision",
    );
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "approval:resolved")?.approved, true, "the resolved question");
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(ran, ["remove a"], "what the tools ran");
  },

  async "keeps asking about a call that waits once configure takes its tier out of the rule"({
    instance,
    script,
    ran,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.configure({ requiresApproval: [] });
    assertEqual((await instance.listSessions())[0]?.status, "awaiting_approval", "the session's status");
    assertEqual(ran, [], "what ran before the decision");
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(ran, ["remove a"], "what the tools ran");
  },

  async "ends a call that waits for a decision with the abort of its run, and takes no decision after"({
    instance,
    script,
    ran,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await Promise.all([session.abort(), session.abort()]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "run:end")?.reason, "aborted", "the run's end");
    const view = foldItems(items);
    const call = view.items.find((item) => item.kind === "tool");
    assertEqual(
      { pendingApprovals: view.pendingApprovals, status: call?.status, approval: call?.approval },
      { pendingApprovals: [], status: "aborted" },
      "the view after the abort",
    );
    const toolCallId = await callId(session, "rm-1");
    await assertRejects(
      () => session.approve([{ toolCallId, approved: true }]),
      ApprovalNotPendingError,
      "a decision after the abort",
    );
    assertEqual(ran, [], "what the tools ran");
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
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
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
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(ran, ["report", "remove a", "lookup a"], "what the tools ran");
  },

  async "keeps a declined call from running and hands the model the decline with the operator's comment"({
    instance,
    script,
    ran,
    requests,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Kept it.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    const toolCallId = await callId(session, "rm-1");
    await session.approve([{ toolCallId, approved: false, comment: "Keep the apples." }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      eventOf(items, "approval:resolved"),
      { type: "approval:resolved", toolCallId, approved: false, comment: "Keep the apples." },
      "the resolved question",
    );
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(ran, [], "what the tools ran");
    assertDeclined(requests, "This call was declined: Keep the apples.");
  },

  async "hands the model the bare decline for a call declined with a blank comment"({
    instance,
    script,
    ran,
    requests,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Kept it.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Remove a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: false, comment: "  " }]);
    await readUntil(session, isRunEnd);
    assertEqual(ran, [], "what the tools ran");
    assertDeclined(requests, "This call was declined.");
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
    const toolCallId = await callId(session, "rm-1");
    await assertRejects(
      () =>
        session.approve([
          { toolCallId, approved: false },
          // A name every object has, which no record of the decisions may take for one.
          { toolCallId: "toString", approved: true },
        ]),
      ApprovalNotPendingError,
      "a batch with a call that is not waiting",
    );
    assertEqual(
      await session.approve([{ toolCallId, approved: true }]),
      [{ toolCallId, outcome: "applied" }],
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
    const toolCallId = await callId(session, "look-1");
    assertEqual(
      eventOf(asked, "approval:request"),
      { type: "approval:request", toolCallId, toolName: "lookup", tier: "read", args: { key: "a" } },
      "the question",
    );
    assertEqual(ran, [], "what ran before the decision");
    await session.approve([{ toolCallId, approved: true }]);
    await readUntil(session, isRunEnd);
    await session.submit({ text: "Look up b", requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      replayedEvents(items).flatMap((event) =>
        event.type === "approval:request" ? [modelCallId(event.toolCallId)] : [],
      ),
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
    assertEqual(eventOf(asked, "approval:request")?.toolCallId, await callId(session, "look-1"), "the call that waits");
    assertEqual(ran, ["hold"], "what ran before the decision");
    await session.approve([{ toolCallId: await callId(session, "look-1"), approved: true }]);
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
    assertEqual(eventOf(asked, "approval:request")?.toolCallId, await callId(session, "look-2"), "the call that waits");
    assertEqual(ran, ["hold", "lookup a"], "what ran before the decision");
    await session.approve([{ toolCallId: await callId(session, "look-2"), approved: true }]);
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      replayedEvents(items).flatMap((event) =>
        event.type === "approval:request" ? [modelCallId(event.toolCallId)] : [],
      ),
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
    await session.approve([{ toolCallId: await callId(session, "look-1"), approved: true }]);
    assertEqual(eventOf(await readUntil(session, isRunEnd), "run:end")?.code, "turn_limit", "the first run's end");
    await session.continue({ requestId: "c1" });
    await readUntil(session, asksAbout("look-2"));
    assertEqual(ran, ["lookup a"], "what ran before the second decision");
    await session.approve([{ toolCallId: await callId(session, "look-2"), approved: true }]);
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
    await readUntil(session, asksAbout("look-2"));
    await session.approve([{ toolCallId: await callId(session, "look-2"), approved: true }]);
    await readUntil(session, runEnds(2));
    await session.continue({ requestId: "c2" });
    await readUntil(session, asksAbout("look-3"));
    assertEqual(ran, ["lookup a", "lookup b"], "what ran before the third call's decision");
    await session.approve([{ toolCallId: await callId(session, "look-3"), approved: true }]);
    await readUntil(session, runEnds(3));
    await session.submit({ text: "Look up d", requestId: "m2" });
    const items = await readUntil(session, runEnds(4));
    assertEqual(
      replayedEvents(items).flatMap((event) =>
        event.type === "approval:request" ? [modelCallId(event.toolCallId)] : [],
      ),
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
    await readUntil(session, asksAbout("look-1"));
    assertEqual(ran, ["hold"], "what ran before the decision");
    await session.approve([{ toolCallId: await callId(session, "look-1"), approved: true }]);
    await readUntil(session, runEnds(2));
    assertEqual(ran, ["hold", "lookup a"], "what the tools ran");
  },

  async "takes a rule naming a tier the agent declares and none of its tools has, for a session, a submit and a continue"({
    instance,
    script,
    ran,
  }) {
    script([callTool("lookup", { key: "a" }, "look-1"), fauxAssistantMessage("Apples.")]);
    const rule = { add: ["network"] };
    const { id } = await instance.createSession({ requiresApproval: rule });
    const session = instance.session(id);
    await session.configure({ requiresApproval: ["network"] });
    assertEqual((await session.settings()).requiresApproval, ["network"], "the session's rule");
    await session.submit({ text: "Look up a", requestId: "m1", requiresApproval: rule });
    await readUntil(session, isRunEnd);
    assertEqual(ran, ["lookup a"], "what ran unasked");
    await session.wait((await session.continue({ requestId: "c1", requiresApproval: rule })).submissionId);
  },

  async "refuses a requiresApproval that is not { add } of the agent's tiers, for a submit and a continue, admitting nothing"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("Hello.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait((await session.submit({ text: "Hi", requestId: "m1" })).submissionId);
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
      // SAFETY: what a caller that does not typecheck may send.
      const input = { requestId: "c1", requiresApproval: rule as never };
      await assertRejects(
        () => session.submit({ text: "Look", ...input }),
        InvalidRequestError,
        `submit ${show(rule)}`,
      );
      await assertRejects(() => session.continue(input), InvalidRequestError, `continue ${show(rule)}`);
    }
    // None of them took the requestId, so this continue starts a run.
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
    autoApprove(({ toolCallId }) => modelCallId(toolCallId) === "auto-1");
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
    await session.approve([{ toolCallId: await callId(session, "op-1"), approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(
      approvals,
      [
        { toolCallId: await callId(session, "op-1"), approvedBy: "operator" },
        { toolCallId: await callId(session, "auto-1"), approvedBy: "auto" },
        { toolCallId: await callId(session, "read-1") },
      ],
      "who approved each call, as its tool read it",
    );
  },

  async "asks about a call the model gave an earlier call's id by an id of its own, which no earlier decision reaches"({
    instance,
    script,
    ran,
  }) {
    // Some providers give the calls of every reply the same ids.
    script([
      callTool("remove", { key: "a" }, "call-0"),
      callTool("remove", { key: "b" }, "call-0"),
      fauxAssistantMessage("Removed both."),
      callTool("remove", { key: "c" }, "call-0"),
      fauxAssistantMessage("Removed c."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    const live: StreamItem[] = [];
    const following = (async () => {
      const ends = runEnds(2);
      live.push(...(await readUntil(session, ends)));
    })();
    const decided: string[] = [];
    for (const [index, key] of ["a", "b", "c"].entries()) {
      if (key !== "b") await session.submit({ text: `Remove ${key}`, requestId: key });
      let asked = 0;
      const items = await readUntil(session, (event) => event.type === "approval:request" && ++asked === index + 1);
      const view = foldItems(items);
      const [toolCallId = fail(`nothing waits for a decision about ${key}`)] = view.pendingApprovals;
      const waiting = view.items.findLast((item) => item.kind === "tool");
      assertEqual(
        { toolCallId: waiting?.toolCallId, args: waiting?.args, status: waiting?.status },
        { toolCallId, args: { key }, status: "awaiting_approval" },
        `the call that waits for a decision about ${key}`,
      );
      if (decided.includes(toolCallId)) fail(`the call that removes ${key} has the id of an earlier call`);
      // An approval sent again, as after a lost response, decides nothing about the call that waits now.
      for (const earlier of decided) {
        assertEqual(
          await session.approve([{ toolCallId: earlier, approved: true }]),
          [{ toolCallId: earlier, outcome: "already_decided" }],
          "an earlier call's decision sent again",
        );
      }
      assertEqual(ran.length, index, `the calls that ran before the decision about ${key}`);
      await session.approve([{ toolCallId, approved: key !== "b" }]);
      decided.push(toolCallId);
      if (key !== "a") await readUntil(session, runEnds(index));
      else await eventually(() => ran.length === 1, "the first call's run");
      if (key === "b") ran.push("declined b");
    }
    await following;
    assertEqual(ran, ["remove a", "declined b", "remove c"], "what the tools ran");
    const replayed = await readToNow(session);
    assertEqual(foldItems(replayed), foldItems(live), "the view of a reader that comes after the runs");
    assertEqual(
      foldItems(replayed).items.flatMap((item) =>
        item.kind === "tool" ? [{ id: item.toolCallId, args: item.args, approved: item.approval?.approved }] : [],
      ),
      [
        { id: decided[0], args: { key: "a" }, approved: true },
        { id: decided[1], args: { key: "b" }, approved: false },
        { id: decided[2], args: { key: "c" }, approved: true },
      ],
      "each call and its own decision",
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
    const first = await callId(session, "call-0");
    await session.approve([{ toolCallId: first, approved: true }]);
    await readUntil(session, isRunEnd);
    await session.configure({ requiresApproval: [] });
    await session.submit({ text: "Remove b", requestId: "m2" });
    await readUntil(session, runEnds(2));
    assertEqual(
      approvals,
      [{ toolCallId: first, approvedBy: "operator" }, { toolCallId: await callId(session, "call-0") }],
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
    const toolCallId = await callId(session, "rm-1");
    for (const [items, what] of [
      [live, "live"],
      [replayed, "replayed"],
    ] as const) {
      assertEqual(eventOf(items, "approval:request"), undefined, `the question, ${what}`);
      assertEqual(
        eventOf(items, "approval:resolved"),
        { type: "approval:resolved", toolCallId, approved: true, auto: true },
        `the decision, ${what}`,
      );
    }
    const view = foldItems(replayed);
    const call = view.items.find((item) => item.kind === "tool");
    assertEqual(call?.kind === "tool" ? call.approval : undefined, { approved: true, auto: true }, "the view's call");
    assertEqual(ran, ["remove a"], "what the tools ran");
    assertEqual(
      checked.map(({ signal: _signal, state: _state, ...call }) => call),
      [
        {
          scope: instance.scope,
          sessionId: id,
          metadata: { mode: "auto" },
          toolCallId,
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
    await readUntil(session, asksAbout("rm-1"));
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
    await readUntil(session, asksAbout("rm-2"));
    await session.approve([{ toolCallId: await callId(session, "rm-2"), approved: true }]);
    const items = await readUntil(session, isRunEnd);
    const [first, second] = [await callId(session, "rm-1"), await callId(session, "rm-2")];
    assertEqual(
      replayedEvents(items).flatMap((event) =>
        event.type === "approval:resolved" ? [{ toolCallId: event.toolCallId, auto: event.auto }] : [],
      ),
      [
        { toolCallId: first, auto: undefined },
        { toolCallId: second, auto: undefined },
      ],
      "the decisions",
    );
    assertEqual(
      checked.map(({ toolCallId }) => toolCallId),
      [first, second],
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
    assertEqual(eventOf(asked, "approval:request")?.toolCallId, await callId(session, "rm-1"), "the call that waits");
    assertEqual(ran, [], "what ran before the decision");
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "approval:resolved")?.auto, undefined, "the decision");
    assertEqual(checked, [], "the calls autoApprove was asked about");
  },

  async "ends a run's calls past maxToolCalls unasked, counting those before an approval, and lets the next run call again"({
    instance,
    script,
    ran,
    requests,
  }) {
    const round = [
      fauxToolCall("lookup", { key: "b" }, { id: "look-1" }),
      fauxToolCall("lookup", { key: "c" }, { id: "look-2" }),
      fauxToolCall("remove", { key: "d" }, { id: "remove-2" }),
    ];
    script([
      callTool("remove", { key: "a" }, "remove-1"),
      fauxAssistantMessage(round, { stopReason: "toolUse" }),
      fauxAssistantMessage("I could not finish."),
      callTool("lookup", { key: "e" }, "look-3"),
      fauxAssistantMessage("Apples."),
    ]);
    const session = instance.session((await instance.createSession({ maxToolCalls: 2 })).id);
    const { submissionId } = await session.submit({ text: "Tidy up", requestId: "m1" });
    await readUntil(session, asksAbout("remove-1"));
    await session.approve([{ toolCallId: await callId(session, "remove-1"), approved: true }]);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "I could not finish." }, "the outcome");
    assertEqual(ran, ["remove a", "lookup b"], "what the tools ran");
    assertEqual(
      resultRead(requests),
      { isError: true, content: [{ type: "text", text: toolCallLimitText(2) }] },
      "what the model read of the last call",
    );
    const items = await readToNow(session);
    const ends = items.flatMap(({ event }) =>
      event.type === "tool:end" ? [`${modelCallId(event.toolCallId)} ${event.status}`] : [],
    );
    assertEqual(ends.toSorted(), ["look-1 ok", "look-2 error", "remove-1 ok", "remove-2 error"], "the calls' ends");
    const usedUp = "The run used up its tool calls.";
    assertEqual(shownErrors(items), [usedUp, usedUp], "what a client reads of the calls' errors");
    assertEqual(items.filter(({ event }) => event.type === "approval:request").length, 1, "the questions");
    await session.wait((await session.submit({ text: "And e?", requestId: "m2" })).submissionId);
    assertEqual(ran, ["remove a", "lookup b", "lookup e"], "what the tools ran with the next run");
  },

  async "ends the calls of a reply that brings its run to maxRunCost unasked, and lets the next run call again"({
    instance,
    script,
    ran,
    requests,
  }) {
    const round = [
      fauxToolCall("lookup", { key: "b" }, { id: "look-1" }),
      fauxToolCall("remove", { key: "c" }, { id: "remove-2" }),
    ];
    // Each reply costs 1.
    script([
      callTool("remove", { key: "a" }, "remove-1"),
      fauxAssistantMessage(round, { stopReason: "toolUse" }),
      callTool("lookup", {}, "look-2"),
      fauxAssistantMessage("I could not finish."),
      callTool("lookup", { key: "d" }, "look-3"),
      fauxAssistantMessage("Apples."),
    ]);
    const session = instance.session((await instance.createSession({ maxRunCost: 2 })).id);
    const { submissionId } = await session.submit({ text: "Tidy up", requestId: "m1" });
    await readUntil(session, asksAbout("remove-1"));
    await session.approve([{ toolCallId: await callId(session, "remove-1"), approved: true }]);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "I could not finish." }, "the outcome");
    assertEqual(ran, ["remove a"], "what the tools ran");
    assertEqual(
      resultRead(requests),
      { isError: true, content: [{ type: "text", text: RUN_COST_LIMIT_TEXT }] },
      "what the model read of a call past it whose arguments the tool refuses",
    );
    const items = await readToNow(session);
    const reached = "The run reached its cost limit.";
    assertEqual(shownErrors(items), [reached, reached, reached], "what a client reads of the calls' errors");
    assertEqual(items.filter(({ event }) => event.type === "approval:request").length, 1, "the questions");
    await session.wait((await session.submit({ text: "And d?", requestId: "m2" })).submissionId);
    assertEqual(ran, ["remove a", "lookup d"], "what the tools ran with the next run");
  },

  async "counts what a run's sub-agents spent against its maxRunCost, from the reply after their call"({
    instance,
    script,
    ran,
  }) {
    script([
      callTool("research", { task: "Look into a" }, "d-1"),
      fauxAssistantMessage("A is apples."),
      callTool("lookup", { key: "b" }, "look-1"),
      fauxAssistantMessage("Apples."),
    ]);
    const session = instance.session((await instance.createSession({ maxRunCost: 3 })).id);
    const { submissionId } = await session.submit({ text: "What is a?", requestId: "m1" });
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Apples." }, "the outcome");
    assertEqual(ran, [], "what the tools ran");
    const ends = (await readToNow(session)).flatMap(({ event }) =>
      event.type === "tool:end" ? [`${modelCallId(event.toolCallId)} ${event.status}`] : [],
    );
    assertEqual(ends, ["d-1 ok", "look-1 error"], "the calls' ends");
  },

  async "counts the cost of a continue anew, and lets a call that waits go on when a configure lowers maxRunCost"({
    instance,
    script,
    ran,
  }) {
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("remove", { key: "b" }, "remove-1"),
      callTool("lookup", { key: "c" }, "look-2"),
      fauxAssistantMessage("Done."),
    ]);
    const session = instance.session((await instance.createSession({ maxTurns: 1, maxRunCost: 2 })).id);
    await session.submit({ text: "Tidy up", requestId: "m1" });
    await readUntil(session, runEnds(1));
    await session.configure({ maxTurns: null });
    const { submissionId } = await session.continue({ requestId: "c1" });
    await readUntil(session, asksAbout("remove-1"));
    await session.configure({ maxRunCost: 1 });
    await session.approve([{ toolCallId: await callId(session, "remove-1"), approved: true }]);
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Done." }, "the outcome");
    assertEqual(ran, ["lookup a", "remove b"], "what the tools ran");
  },

  async "counts a continue's calls anew against maxToolCalls"({ instance, script, ran }) {
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("lookup", { key: "b" }, "look-2"),
      callTool("lookup", { key: "c" }, "look-3"),
    ]);
    const session = instance.session((await instance.createSession({ maxTurns: 1, maxToolCalls: 1 })).id);
    await session.submit({ text: "Look them up", requestId: "m1" });
    await readUntil(session, runEnds(1));
    await session.continue({ requestId: "c1" });
    await readUntil(session, runEnds(2));
    await session.continue({ requestId: "c2" });
    await readUntil(session, runEnds(3));
    assertEqual(ran, ["lookup a", "lookup b", "lookup c"], "what the tools ran");
  },

  async "counts anew against maxToolCalls the calls of a continue that takes a message the failed run left queued"({
    instance,
    script,
    ran,
  }) {
    script([callTool("remove", { key: "a" }, "remove-1"), callTool("lookup", { key: "b" }, "look-1")]);
    const session = instance.session((await instance.createSession({ maxTurns: 1, maxToolCalls: 1 })).id);
    await session.submit({ text: "Tidy up", requestId: "m1" });
    await readUntil(session, asksAbout("remove-1"));
    await session.submit({ text: "And b?", requestId: "m2" });
    await session.approve([{ toolCallId: await callId(session, "remove-1"), approved: true }]);
    await readUntil(session, runEnds(1));
    await session.continue({ requestId: "c1" });
    await readUntil(session, runEnds(2));
    assertEqual(ran, ["remove a", "lookup b"], "what the tools ran");
  },

  async "tells the model of maxToolCalls for a call past it whose arguments the tool refuses"({
    instance,
    script,
    ran,
    requests,
  }) {
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("lookup", {}, "look-2"),
      fauxAssistantMessage("Apples."),
    ]);
    const session = instance.session((await instance.createSession({ maxToolCalls: 1 })).id);
    const { submissionId } = await session.submit({ text: "Look them up", requestId: "m1" });
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Apples." }, "the outcome");
    assertEqual(ran, ["lookup a"], "what the tools ran");
    assertEqual(
      resultRead(requests),
      { isError: true, content: [{ type: "text", text: toolCallLimitText(1) }] },
      "what the model read of the last call",
    );
  },

  async "lets a call that waits for a decision or a reply go on when a configure lowers maxToolCalls, and ends the calls after it"({
    instance,
    script,
    asked,
    ran,
  }) {
    const rest = [callTool("lookup", { key: "c" }, "look-2"), fauxAssistantMessage("Done.")];
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("remove", { key: "b" }, "wait-1"),
      ...rest,
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("ask", { question: "Which?" }, "wait-1"),
      ...rest,
    ]);
    const lowered = async (
      waits: "approval:request" | "reply:wait",
      settle: (session: MotokoSession) => Promise<unknown>,
    ) => {
      const session = instance.session((await instance.createSession()).id);
      const { submissionId } = await session.submit({ text: "Tidy up", requestId: "m1" });
      await readUntil(session, (event) => event.type === waits);
      await session.configure({ maxToolCalls: 1 });
      await settle(session);
      await session.wait(submissionId);
      const ends = (await readToNow(session)).flatMap(({ event }) =>
        event.type === "tool:end" ? [`${modelCallId(event.toolCallId)} ${event.status}`] : [],
      );
      assertEqual(ends, ["look-1 ok", "wait-1 ok", "look-2 error"], `the calls' ends after ${waits}`);
    };
    await lowered("approval:request", async (session) =>
      session.approve([{ toolCallId: await callId(session, "wait-1"), approved: true }]),
    );
    await lowered("reply:wait", async (session) => {
      const { toolCallId, token } = asked[0]!.replyTo;
      await session.reply({ toolCallId, token, text: "The red one." });
    });
    assertEqual(ran, ["lookup a", "remove b", "lookup a"], "what the tools ran");
  },
};

/** A tool that archives a note, whose calls wait for approval, with a `check` that tells `ran` of its runs. */
const checkedTool = (ran: string[], check: NonNullable<ToolSpec<unknown, typeof noteKey, JsonValue>["check"]>) =>
  defineTool({
    name: "archive",
    description: "Archive a note",
    tier: "write",
    parameters: noteKey,
    async check(args, context) {
      ran.push(`check ${args.key}`);
      return check(args, context);
    },
    async execute({ key }) {
      ran.push(`archive ${key}`);
      return { text: `archived ${key}` };
    },
  });

/** What the model read of the tool's result that its last request ended with. */
function resultRead(requests: readonly (readonly Message[])[]) {
  const message = requests.at(-1)?.at(-1);
  if (message?.role !== "toolResult") return fail(`the last request ended with ${show(message)}`);
  return { isError: message.isError, content: message.content };
}

function assertDeclined(requests: readonly (readonly Message[])[], text: string): void {
  const read = { isError: true, content: [{ type: "text", text }] };
  assertEqual(resultRead(requests), read, "what the model read of the declined call");
}
