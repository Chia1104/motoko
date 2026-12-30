import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";

import type { Spent, StreamItem } from "@chia1104/motoko-wire";

import { BudgetExceededError, SessionNotFoundError } from "../errors.ts";
import { DROPPED_ASK_ANSWER } from "../replies.ts";
import { addSpent, nothingSpent, overBudget, sumSpent, totalsOf } from "../usage.ts";

import {
  assertEqual,
  assertRejects,
  callTool,
  childOf,
  eventually,
  fail,
  inputsOf,
  isRunEnd,
  readUntil,
  runEnds,
  runEndsOf,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

/** What the replies of a stream report they spent. */
function reported(items: readonly StreamItem[]): Spent {
  let spent = nothingSpent();
  for (const { event } of items) {
    if (event.type === "assistant:end" && event.usage !== undefined) {
      spent = addSpent(spent, totalsOf(event.usage), "faux/faux-1");
    }
  }
  return spent;
}

/** What a session spent, and its budget. */
export const usageCases: Record<string, RuntimeCase> = {
  async "counts what each reply spent, a child session's in its parent's, and an instance's sessions together"({
    instance,
    script,
  }) {
    script([
      callTool("research", { task: "Look into a" }, "d-1"),
      fauxAssistantMessage("A is apples."),
      fauxAssistantMessage("It is apples."),
      fauxAssistantMessage("Hello."),
    ]);
    const parent = instance.session((await instance.createSession()).id);
    await parent.submit({ text: "What is a?", requestId: "m1" });
    const items = await readUntil(parent, isRunEnd);
    const child = instance.session(childOf(items, "d-1"));
    const childItems = await readUntil(child, isRunEnd);
    const other = instance.session((await instance.createSession()).id);
    await other.submit({ text: "Hi", requestId: "m1" });
    const otherItems = await readUntil(other, isRunEnd);

    const family = sumSpent([reported(items), reported(childItems)]);
    if (family.total.output === 0) fail("the faux replies reported no usage");
    assertEqual(await parent.usage(), family, "the parent's usage, its child's included");
    assertEqual(await child.usage(), reported(childItems), "the child's usage");
    assertEqual(await instance.usage(), sumSpent([family, reported(otherItems)]), "the instance's usage");
  },

  async "refuses an input once a session spent its budget, but a retry of one admitted, until configure raises it"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
    const { id } = await instance.createSession({ budget: { maxTokens: 1 } });
    const session = instance.session(id);
    assertEqual((await session.settings()).budget, { maxTokens: 1 }, "the session's budget");
    const first = await session.submit({ text: "One", requestId: "m1" });
    await readUntil(session, isRunEnd);
    await assertRejects(() => session.submit({ text: "Two", requestId: "m2" }), BudgetExceededError, "a submit");
    await assertRejects(() => session.continue({ requestId: "c1" }), BudgetExceededError, "a continue");
    assertEqual(await session.submit({ text: "One", requestId: "m1" }), first, "a retry of the admitted input");

    await session.configure({ budget: { maxTokens: 1_000_000, maxCost: 5 } });
    await session.submit({ text: "Two", requestId: "m2" });
    await readUntil(session, runEnds(2));
    await session.configure({ budget: null });
    assertEqual((await session.settings()).budget, undefined, "the budget taken away");
  },

  async "stops a run that starts once its session spent its budget, before its request, and withdraws the queue behind it"({
    instance,
    script,
    lastMessages,
  }) {
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    script([
      async () => {
        await answered;
        return fauxAssistantMessage("One.");
      },
      fauxAssistantMessage("Two."),
    ]);
    const budget = { maxTokens: 1 };
    const { id } = await instance.createSession({ budget });
    const session = instance.session(id);
    // Both are admitted while the first run's request waits, before the session spent anything.
    const first = await session.submit({ text: "One", requestId: "m1" });
    const second = await session.submit({ text: "Two", requestId: "m2" });
    const third = await session.submit({ text: "Three", requestId: "m3" });
    answer();
    const items = await readUntil(session, runEnds(2));

    const spent = overBudget(budget, await session.usage()) ?? fail("the first run spent nothing");
    const error = new BudgetExceededError(id, spent).message;
    assertEqual(await session.wait(first.submissionId), { status: "answered", text: "One." }, "the first input");
    assertEqual(
      await session.wait(second.submissionId),
      { status: "unanswered", reason: "error", code: "budget_exceeded", error },
      "the input of the run the budget stopped",
    );
    assertEqual(
      await session.wait(third.submissionId),
      { status: "unanswered", reason: "withdrawn" },
      "the input queued behind it",
    );
    assertEqual(
      runEndsOf(items),
      [
        { type: "run:end", reason: "done" },
        { type: "run:end", reason: "error", code: "budget_exceeded", error },
      ],
      "the runs' ends",
    );
    assertEqual(
      inputsOf(items).map(({ text }) => text),
      ["One", "Two"],
      "the inputs the runs took",
    );
    assertEqual(lastMessages.length, 1, "the model requests");
  },

  async "answers the ask of a run a budget stopped with why, and an ask queued behind it as never answered"({
    instance,
    script,
    delivered,
  }) {
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    script([
      async () => {
        await answered;
        return fauxAssistantMessage("One.");
      },
      fauxAssistantMessage("Two."),
    ]);
    const budget = { maxTokens: 1 };
    const { id } = await instance.createSession({ budget });
    const session = instance.session(id);
    const asker = (await instance.createSession()).id;
    const replyTo = (toolCallId: string) => ({
      scope: instance.scope,
      sessionId: asker,
      toolCallId,
      token: "t".repeat(48),
    });
    await session.submit({ text: "One", requestId: "m1" });
    await session.submit({ text: "Two", requestId: "m2", replyTo: replyTo("q-2") });
    await session.submit({ text: "Three", requestId: "m3", replyTo: replyTo("q-3") });
    answer();
    await readUntil(session, runEnds(2));
    await eventually(() => delivered.length === 2, "the deliveries");

    const spent = overBudget(budget, await session.usage()) ?? fail("the first run spent nothing");
    const error = new BudgetExceededError(id, spent).message;
    assertEqual(
      delivered
        .map(({ to, ...answer }) => ({ toolCallId: to.toolCallId, ...answer }))
        .toSorted((a, b) => a.toolCallId.localeCompare(b.toolCallId)),
      [
        {
          toolCallId: "q-2",
          text: `The asked agent ended without an answer (budget_exceeded: ${error}).`,
          isError: true,
          reason: "error",
          code: "budget_exceeded",
        },
        { toolCallId: "q-3", ...DROPPED_ASK_ANSWER },
      ],
      "the deliveries",
    );
  },

  async "refuses a budget that is not one"({ instance }) {
    for (const budget of [{ maxCost: -1 }, { maxTokens: Number.POSITIVE_INFINITY }, { limit: 3 }]) {
      // SAFETY: what a caller that does not typecheck may pass.
      await assertRejects(
        () => instance.createSession({ budget: budget as never }),
        TypeError,
        `budget ${JSON.stringify(budget)}`,
      );
    }
  },

  async "estimates a session's next request from its newest reply's usage and the messages after it"({
    instance,
    script,
  }) {
    // Replies made as each request comes, as a provider's are, so each is newer than what its request read.
    script([
      () => fauxAssistantMessage("Hello."),
      () => fauxAssistantMessage(fauxToolCall("lookup", { key: "a" }, { id: "look-1" }), { stopReason: "toolUse" }),
    ]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    assertEqual(await session.contextTokens(), 0, "an empty session's");
    await session.submit({ text: "Hi", requestId: "m1" });
    const counted = (items: readonly StreamItem[], index: number) => {
      const usage = items.flatMap(({ event }) => (event.type === "assistant:end" ? [event.usage] : []))[index];
      if (usage === undefined) fail(`reply ${index} reported no usage`);
      return usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    };
    const first = await readUntil(session, isRunEnd);
    assertEqual(await session.contextTokens(), counted(first, 0), "after a reply, its usage");
    await session.submit({ text: "Look up a", requestId: "m2" });
    const second = await readUntil(session, runEnds(2));
    // The run ends at its turn limit after the round, so the lookup's result is the last message the model reads.
    assertEqual(
      await session.contextTokens(),
      counted(second, 1) + estimateTextTokens("note a: apples"),
      "after a round, the reply's usage and its result's estimate",
    );
    await session.delete();
    await assertRejects(() => session.contextTokens(), SessionNotFoundError, "a deleted session's");
  },
};
