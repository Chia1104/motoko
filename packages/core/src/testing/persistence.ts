import { getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import * as z from "zod";

import { foldEvents } from "@chia1104/motoko-wire";

import { defineTool } from "../tool.ts";

import {
  assertEqual,
  assertRejects,
  callTool,
  eventOf,
  inputsOf,
  isRunEnd,
  readUntil,
  runEnds,
  typesOf,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

const viewOf = (items: Awaited<ReturnType<typeof readUntil>>) => foldEvents(items.map((item) => item.event));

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
      tools: { remove: ["remove"] },
      requiresApproval: ["read"],
      budget: { maxTokens: 1_000_000 },
      metadata: { project: "p" },
    });
    const session = instance.session(first.id);
    const { submissionId } = await session.submit({ text: "Hi", requestId: "m1" });
    const outcome = await session.wait(submissionId);
    const second = await instance.createSession();
    await instance.session(second.id).rename("Second");
    const before = {
      sessions: await instance.listSessions(),
      settings: [await session.settings(), await instance.session(second.id).settings()],
      usage: await session.usage(),
      total: await instance.usage(),
      view: viewOf(await readUntil(session, isRunEnd)),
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
    assertEqual(viewOf(await readUntil(again, isRunEnd)), before.view, "the view its stream folds after a restart");
    assertEqual(await again.wait(submissionId), outcome, "a settled submission's outcome after a restart");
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
};
