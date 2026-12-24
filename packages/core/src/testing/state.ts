import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import * as z from "zod";

import { defineState } from "../state.ts";
import { defineTool } from "../tool.ts";

import {
  assertEqual,
  callTool,
  eventOf,
  eventually,
  fail,
  isRunEnd,
  readUntil,
  runEnds,
  show,
  typesOf,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

const Pages = defineState({ name: "pages", schema: z.array(z.string()), initial: [] });

/** Finds a page, which it notes in the session's state, then ends as `page` says. */
const find = defineTool({
  name: "find",
  description: "Find a page",
  tier: "read",
  parameters: z.object({ page: z.string() }),
  async execute({ page }, { state }) {
    state.update(Pages, (pages) => (page === "broken" ? ([1] as never) : [...pages, page]));
    if (page === "throws") throw new Error("Nothing found.");
    return { text: `found ${page}`, ...(page === "fails" && { isError: true }) };
  },
});

/** Reads the session's pages in `execute`, or in `check` for the page `checked`. */
const list = (seen: string[][]) =>
  defineTool({
    name: "list",
    description: "List the pages found",
    tier: "read",
    parameters: z.object({ page: z.string().optional() }),
    async check({ page }, { state }) {
      if (page !== "checked") return undefined;
      seen.push(await state.get(Pages));
      return { text: "checked" };
    },
    async execute(_args, { state }) {
      seen.push(await state.get(Pages));
      return { text: "listed" };
    },
  });

/** States of a session, which its tools change and its tools and the app's `autoApprove` read. */
export const stateCases: Record<string, RuntimeCase> = {
  async "keeps what a call changed of a session's state for the calls, checks and autoApprove after it, across a restart, and for no other session"({
    script,
    ran,
    autoApprove,
    deployed,
    reopen,
  }) {
    const seen: string[][] = [];
    const agents = [deployed({ add: [find, list(seen)] })];
    autoApprove(async ({ args, state }) => (await state.get(Pages)).includes(String(args.key)));
    script([
      callTool("find", { page: "a" }, "f-1"),
      callTool("list", {}, "l-1"),
      callTool("list", { page: "checked" }, "l-2"),
      callTool("remove", { key: "a" }, "rm-1"),
      fauxAssistantMessage("Done."),
    ]);
    const { instance } = await reopen(agents);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Find a, then remove it", requestId: "m1" });
    const items = await readUntil(instance.session(id), isRunEnd);
    assertEqual(seen, [["a"], ["a"]], "the pages a call and a check read");
    assertEqual(ran, ["remove a"], "what ran unasked");
    if (typesOf(items).includes("approval:request")) fail("autoApprove did not read the state");

    const after = (await reopen(agents)).instance;
    const other = after.session((await after.createSession()).id);
    script([
      callTool("list", {}, "l-3"),
      fauxAssistantMessage("One."),
      callTool("list", {}, "l-4"),
      fauxAssistantMessage("None."),
    ]);
    const { submissionId } = await after.session(id).submit({ text: "List them", requestId: "m2" });
    await after.session(id).wait(submissionId);
    await other.wait((await other.submit({ text: "List them", requestId: "m1" })).submissionId);
    assertEqual(seen.slice(2), [["a"], []], "the pages after a restart, and those of another session");
  },

  async "keeps nothing of a call that threw, gave isError or changed a state to a value its schema refuses, which ends it with an error"({
    script,
    deployed,
    reopen,
  }) {
    const seen: string[][] = [];
    const { instance } = await reopen([deployed({ add: [find, list(seen)] })]);
    const session = instance.session((await instance.createSession()).id);
    const failing = ["throws", "fails", "broken"];
    script([
      ...failing.map((page) => callTool("find", { page }, `f-${page}`)),
      callTool("list", {}, "l-1"),
      fauxAssistantMessage("Nothing."),
    ]);
    await session.submit({ text: "Find them", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    const ends = items.flatMap(({ event }) => (event.type === "tool:end" ? [event] : []));
    assertEqual(
      ends.map(({ status }) => status),
      ["error", "error", "error", "ok"],
      "the calls' ends",
    );
    if (ends[2]?.error?.includes("State `pages`") !== true) fail(`the refused change reads ${show(ends[2]?.error)}`);
    assertEqual(seen, [[]], "the pages kept");
  },

  async "keeps nothing a call changed once its run was aborted, though its tool returned"({
    script,
    deployed,
    reopen,
  }) {
    const seen: string[][] = [];
    let started = false;
    const linger = defineTool({
      name: "linger",
      description: "Find a page once stopped",
      tier: "read",
      parameters: z.object({}),
      async execute(_args, { state, signal }) {
        state.update(Pages, (pages) => [...pages, "late"]);
        started = true;
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { text: "found late" };
      },
    });
    const { instance } = await reopen([deployed({ add: [linger, list(seen)] })]);
    const session = instance.session((await instance.createSession()).id);
    script([callTool("linger", {}, "g-1")]);
    await session.submit({ text: "Find it", requestId: "m1" });
    await eventually(() => started, "the call");
    await session.abort();
    const items = await readUntil(session, isRunEnd);
    assertEqual(eventOf(items, "run:end")?.reason, "aborted", "the run's end");
    script([callTool("list", {}, "l-1"), fauxAssistantMessage("None.")]);
    await session.wait((await session.submit({ text: "List them", requestId: "m2" })).submissionId);
    assertEqual(seen, [[]], "the pages kept");
  },

  async "keeps what each call of a round changed of one state"({ script, deployed, reopen }) {
    const seen: string[][] = [];
    const { instance } = await reopen([deployed({ add: [find, list(seen)] })]);
    const session = instance.session((await instance.createSession()).id);
    const pages = ["a", "b", "c"];
    script([
      fauxAssistantMessage(
        pages.map((page) => fauxToolCall("find", { page }, { id: `f-${page}` })),
        { stopReason: "toolUse" },
      ),
      callTool("list", {}, "l-1"),
      fauxAssistantMessage("Three."),
    ]);
    await session.submit({ text: "Find them", requestId: "m1" });
    const items = await readUntil(session, runEnds(1));
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(seen[0]?.toSorted(), pages, "the pages kept");
  },
};
