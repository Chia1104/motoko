import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import * as z from "zod";

import { defineTool } from "../tool.ts";

import {
  fail,
  assertEqual,
  assertRejects,
  callId,
  callTool,
  eventOf,
  foldItems,
  inputsOf,
  isRunEnd,
  readUntil,
  runEnds,
  typesOf,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

/** What a runtime keeps across a restart, and how a session's settings meet an agent deployed again. */
export const persistenceCases: Record<string, RuntimeCase> = {
  async "keeps its sessions, their settings, titles, usage and streams, and settled waits, across a restart"({
    instance,
    script,
    reopen,
  }) {
    script([fauxAssistantMessage("Hello there.")]);
    const first = await instance.createSession({
      maxTurns: 3,
      maxToolCalls: 5,
      maxRunCost: 9,
      tools: { remove: ["remove"] },
      requiresApproval: ["read"],
      budget: { maxTokens: 1_000_000 },
      metadata: { project: "p" },
    });
    const session = instance.session(first.id);
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
    const outcome = await session.wait(submissionId);
    const second = await instance.createSession();
    await session.rename("First");
    await instance.session(second.id).rename("Second");
    const before = {
      sessions: await instance.listSessions(),
      settings: [await session.settings(), await instance.session(second.id).settings()],
      usage: await session.usage(),
      total: await instance.usage(),
      view: foldItems(await readUntil(session, isRunEnd)),
    };

    const { instance: reopened } = await reopen();
    const again = reopened.session(first.id);
    assertEqual(await reopened.listSessions(), before.sessions, "the sessions after a restart");
    assertEqual(
      [await again.settings(), await reopened.session(second.id).settings()],
      before.settings,
      "the settings after a restart",
    );
    assertEqual(await again.usage(), before.usage, "the session's usage after a restart");
    assertEqual(await reopened.usage(), before.total, "the instance's usage after a restart");
    assertEqual(foldItems(await readUntil(again, isRunEnd)), before.view, "the view its stream folds after a restart");
    assertEqual(await again.wait(submissionId), outcome, "a settled submission's outcome after a restart");
    assertEqual((await again.rename(null)).title, "Hi", "the title after null, after a restart");
  },

  async "keeps the metadata an app read, changed and wrote back, across a restart, and none it did not write back"({
    instance,
    reopen,
  }) {
    const { id } = await instance.createSession({ metadata: { project: { stage: "draft" } } });
    const session = instance.session(id);
    const { metadata = fail("the session has no metadata") } = await session.settings();
    metadata.project = { stage: "done" };
    assertEqual(
      (await session.settings()).metadata,
      { project: { stage: "draft" } },
      "the metadata before it is written back",
    );
    await session.configure({ metadata });
    const { instance: reopened } = await reopen();
    assertEqual((await reopened.session(id).settings()).metadata, metadata, "the metadata after a restart");
  },

  async "lists a session whose call waits for a decision as awaiting_approval after a restart"({
    instance,
    script,
    reopen,
  }) {
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Remove a", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "approval:request");

    const { instance: reopened } = await reopen();
    const session = reopened.session(id);
    assertEqual(
      (await reopened.listSessions()).map((info) => info.status),
      ["awaiting_approval"],
      "the listed status after a restart",
    );
    await session.approve([{ toolCallId: await callId(session, "rm-1"), approved: true }]);
    await readUntil(session, isRunEnd);
    assertEqual(
      (await reopened.listSessions()).map((info) => info.status),
      ["idle"],
      "the status once it ended",
    );
  },

  async "returns the first session and submission to a requestId retried after a restart, and runs neither again"({
    instance,
    script,
    reopen,
  }) {
    script([fauxAssistantMessage("Hello there."), fauxAssistantMessage("Still here.")]);
    const created = await instance.createSession({ requestId: "s1" });
    const submitted = await instance.session(created.id).submit({ text: "Hi", requestId: "m1" });
    await instance.session(created.id).wait(submitted.submissionId);

    const { instance: reopened } = await reopen();
    assertEqual((await reopened.createSession({ requestId: "s1" })).id, created.id, "the session a retry returns");
    assertEqual(await reopened.listSessions().then((sessions) => sessions.length), 1, "the sessions after a retry");
    const session = reopened.session(created.id);
    assertEqual(await session.submit({ text: "Hi", requestId: "m1" }), submitted, "the submission a retry returns");
    const next = await session.submit({ text: "Still there?", requestId: "m2" });
    assertEqual(
      await session.wait(next.submissionId),
      { status: "answered", text: "Still here." },
      "the answer to the next input",
    );
    assertEqual(
      inputsOf(await readUntil(session, runEnds(2))).map(({ text }) => text),
      ["Hi", "Still there?"],
      "the inputs the session's runs took",
    );
  },

  async "offers a tool its agent gains to a session that removed others, and not to one that listed its tools"({
    instance,
    script,
    ran,
    deployed,
    extractor,
    reopen,
  }) {
    const listed = await instance.createSession({ tools: ["lookup"] });
    const removed = await instance.createSession({ tools: { remove: ["remove"] } });
    const everything = await instance.createSession();
    const listedLater = await instance.createSession();
    await instance.session(listedLater.id).configure({ tools: ["lookup"] });
    const removedLater = await instance.createSession();
    await instance.session(removedLater.id).configure({ tools: { remove: ["remove"] } });

    const search = defineTool({
      name: "search",
      description: "Search the notes",
      tier: "read",
      parameters: z.object({ query: z.string() }),
      async execute({ query }) {
        ran.push(`search ${query}`);
        return { text: `found ${query}` };
      },
    });
    const grown = deployed({ add: [search] });
    const { instance: reopened } = await reopen([grown, extractor]);
    const names = grown.tools.map((tool) => tool.name);
    const withoutRemove = names.filter((name) => name !== "remove");
    for (const [what, id, tools] of [
      ["listed", listed.id, ["lookup"]],
      ["listed by configure", listedLater.id, ["lookup"]],
      ["removing", removed.id, withoutRemove],
      ["removing by configure", removedLater.id, withoutRemove],
      ["of every tool", everything.id, names],
    ] as const) {
      assertEqual((await reopened.session(id).settings()).tools, tools, `the tools of the session ${what}`);
    }

    const offered: string[][] = [];
    const seeing =
      (step: FauxResponseStep): FauxResponseStep =>
      (...args) => {
        offered.push(getCurrentTools(args[0].messages).map((tool) => tool.name));
        return typeof step === "function" ? step(...args) : step;
      };
    for (const [id, key] of [
      [listed.id, "listed"],
      [removed.id, "removing"],
    ] as const) {
      script([seeing(callTool("search", { query: key }, `call-${key}`)), fauxAssistantMessage("Done.")]);
      const session = reopened.session(id);
      await session.submit({ text: "Search the notes", requestId: "m1" });
      const items = await readUntil(session, isRunEnd);
      assertEqual(typesOf(items).at(-1), "run:end", `the run of the session ${key}`);
      assertEqual(
        eventOf(items, "tool:end")?.status,
        key === "listed" ? "error" : "ok",
        `the end of the call of search in the session ${key}`,
      );
    }
    assertEqual(
      offered.map((tools) => tools.includes("search")),
      [false, true],
      "whether the model was offered search",
    );
    assertEqual(ran, ["search removing"], "what the tools ran");
  },

  async "leaves a tool its agent no longer has out of a session's list, and returns the session to its retry"({
    instance,
    script,
    deployed,
    extractor,
    reopen,
  }) {
    const options = { requestId: "s1", tools: ["lookup", "report"] };
    const { id } = await instance.createSession(options);
    const { instance: reopened } = await reopen([deployed({ remove: ["report"] }), extractor]);
    assertEqual((await reopened.createSession(options)).id, id, "the session a retry returns");
    assertEqual(await reopened.listSessions().then((sessions) => sessions.length), 1, "the sessions after a retry");
    await assertRejects(
      () => reopened.createSession({ ...options, requestId: "s2" }),
      TypeError,
      "a new session that lists a tool its agent no longer has",
    );
    const session = reopened.session(id);
    assertEqual((await session.settings()).tools, ["lookup"], "the session's tools");
    script([fauxAssistantMessage("Hello there.")]);
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
    assertEqual(await session.wait(submissionId), { status: "answered", text: "Hello there." }, "the answer");
  },

  async "gates an existing session's calls by the agent's policy as deployed, unless the session listed its own tiers"({
    instance,
    script,
    ran,
    deployed,
    extractor,
    reopen,
  }) {
    const followed = await instance.createSession();
    const layered = await instance.createSession({ requiresApproval: { remove: ["write"] } });
    const listed = await instance.createSession({ requiresApproval: ["write"] });
    // The policy the agent was deployed with gated "write" alone, so a call of lookup, a "read", waited for nothing.
    const { instance: reopened } = await reopen([deployed({ requiresApproval: ["read", "write"] }), extractor]);
    const waited: Record<string, boolean> = {};
    for (const [key, id] of [
      ["followed", followed.id],
      ["layered", layered.id],
      ["listed", listed.id],
    ] as const) {
      script([callTool("lookup", { key }, `call-${key}`), fauxAssistantMessage("Done.")]);
      const session = reopened.session(id);
      await session.submit({ text: `Look up ${key}`, requestId: "m1" });
      const items = await readUntil(session, (event) => event.type === "approval:request" || isRunEnd(event));
      waited[key] = typesOf(items).includes("approval:request");
      if (waited[key]) await session.approve([{ toolCallId: await callId(session, `call-${key}`), approved: true }]);
      await readUntil(session, isRunEnd);
    }
    assertEqual(
      waited,
      { followed: true, layered: true, listed: false },
      "which sessions' calls of lookup waited for approval",
    );
    assertEqual(ran, ["lookup followed", "lookup layered", "lookup listed"], "what the tools ran");
    assertEqual(
      [
        (await reopened.session(followed.id).settings()).requiresApproval,
        (await reopened.session(layered.id).settings()).requiresApproval,
        (await reopened.session(listed.id).settings()).requiresApproval,
      ],
      [undefined, { remove: ["write"] }, ["write"]],
      "the sessions' rules after a deploy",
    );
  },

  async "tells an existing session's model the agent's instructions as deployed, and keeps its settings and requestIds"({
    instance,
    script,
    deployed,
    extractor,
    reopen,
  }) {
    const prompts: string[] = [];
    const telling =
      (step: FauxResponseStep): FauxResponseStep =>
      (...args) => {
        prompts.push(getCurrentSystemPrompt(args[0].messages));
        return typeof step === "function" ? step(...args) : step;
      };
    script([telling(fauxAssistantMessage("Noted."))]);
    const created = await instance.createSession({
      requestId: "s1",
      budget: { maxTokens: 1_000_000 },
      metadata: { project: "p" },
    });
    const session = instance.session(created.id);
    const submitted = await session.submit({ text: "Note a", requestId: "m1" });
    await session.wait(submitted.submissionId);
    const settings = await session.settings();

    const { instance: reopened } = await reopen([deployed({ instructions: "You file reports." }), extractor]);
    assertEqual((await reopened.createSession({ requestId: "s1" })).id, created.id, "the session a retry returns");
    const again = reopened.session(created.id);
    assertEqual(await again.settings(), settings, "the session's settings after a deploy");
    assertEqual(await again.submit({ text: "Note a", requestId: "m1" }), submitted, "the submission a retry returns");
    script([telling(fauxAssistantMessage("Reported."))]);
    const next = await again.submit({ text: "Report", requestId: "m2" });
    assertEqual(await again.wait(next.submissionId), { status: "answered", text: "Reported." }, "the answer");
    assertEqual(
      prompts.map((prompt) => ({
        notes: prompt.includes("You keep notes."),
        reports: prompt.includes("You file reports."),
      })),
      [
        { notes: true, reports: false },
        { notes: false, reports: true },
      ],
      "the instructions each model request told the model",
    );
  },

  async "asks autoApprove once a call, and keeps what it said across a restart"({
    instance,
    script,
    ran,
    checked,
    autoApprove,
    reopen,
  }) {
    autoApprove(() => false);
    script([callTool("remove", { key: "a" }, "rm-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Remove a", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "approval:request");
    autoApprove(() => true);
    const { instance: reopened } = await reopen();
    const session = reopened.session(id);
    const asked = await readUntil(session, (event) => event.type === "approval:request");
    const toolCallId = await callId(session, "rm-1");
    assertEqual(eventOf(asked, "approval:request")?.toolCallId, toolCallId, "the question after the restart");
    await session.approve([{ toolCallId, approved: true }]);
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "approval:resolved")?.auto, undefined, "the decision");
    assertEqual(
      checked.map((call) => call.toolCallId),
      [toolCallId],
      "the calls autoApprove was asked about",
    );
    assertEqual(ran, ["remove a"], "what the tools ran");
  },
};
