import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import { delegateDetailsSchema, foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, StreamItem } from "@chia1104/motoko-wire";

import type { AgentDefinition } from "../agent.ts";
import { InvalidRequestError, SessionUnsettledError } from "../errors.ts";
import type { MotokoInstance, MotokoRuntime, MotokoSession } from "../session.ts";

import { assertEqual, assertRejects, callTool, childOf, fail, long, PIXEL, readUntil, runEnds } from "./harness.ts";
import type { TestImageStore } from "./harness.ts";

/** A case of the snapshot suite: an instance in the runtime it is exported from, and the runtime it is imported into. */
export interface SnapshotCase {
  /** The instance in `source`, which no other case's name. */
  readonly instance: MotokoInstance;
  readonly source: MotokoRuntime;
  readonly target: MotokoRuntime;
  readonly agent: AgentDefinition;
  readonly ran: string[];
  script(steps: readonly FauxResponseStep[]): void;
  /** What each model request read, but its system prompt and tools, without any message's time. */
  readonly requests: readonly (readonly Message[])[];
  /** The image store both runtimes keep images in. */
  readonly images: TestImageStore;
}

export type SnapshotRuntimeCase = (test: SnapshotCase) => Promise<void>;

/**
 * The view a session's stream folds, with the ids a runtime gives its entries named by the order they come in, the ids
 * of child sessions as `ids` maps them, and images by their type, which a runtime names by where it keeps them.
 */
function viewOf(items: readonly StreamItem[], ids?: Readonly<Record<string, string>>) {
  const names = new Map<string, string>();
  const named = (id: string) => names.get(id) ?? names.set(id, `entry-${names.size}`).get(id)!;
  const events = items.map(({ event }): MotokoEvent => {
    if (event.type === "user") {
      return {
        ...event,
        messageId: named(event.messageId),
        ...(event.images !== undefined && { images: event.images.map(({ mimeType }) => ({ mimeType, data: "AA==" })) }),
      };
    }
    if (event.type === "assistant:end" || event.type === "session:compacted") {
      return { ...event, messageId: named(event.messageId) };
    }
    if (event.type === "tool:update" || event.type === "tool:end") {
      const parsed = delegateDetailsSchema.safeParse(event.details);
      if (parsed.success && ids !== undefined) {
        return { ...event, details: { ...parsed.data, sessionId: ids[parsed.data.sessionId] ?? "" } };
      }
    }
    return event;
  });
  return foldEvents(events);
}

const streamOf = (session: MotokoSession, runs: number) => readUntil(session, runEnds(runs));

/** Sessions an instance holds, its own and its child sessions, with the runs of each, which a case reads back. */
interface Made {
  readonly id: string;
  readonly runs: number;
}

/**
 * Makes sessions of every kind of history in `instance`: tool calls, a decision, a delegate's child session, a
 * rename and settings of every kind.
 */
async function fill(instance: MotokoInstance, script: SnapshotCase["script"]): Promise<Made[]> {
  script([
    callTool("lookup", { key: "a" }, "call-1"),
    fauxAssistantMessage("Apples."),
    callTool("remove", { key: "a" }, "call-2"),
    fauxAssistantMessage("Deleted."),
    callTool("research", { task: "Look into b" }, "call-3"),
    fauxAssistantMessage("b is for bananas."),
    fauxAssistantMessage("Research says bananas."),
  ]);
  const notes = await instance.createSession({
    requestId: "s-notes",
    maxTurns: 5,
    tools: { remove: ["wait"] },
    requiresApproval: ["write"],
    budget: { maxTokens: 1_000_000 },
    metadata: { project: "p" },
  });
  const session = instance.session(notes.id);
  const first = await session.submit({ text: "What is a?", requestId: "m1", metadata: { from: "test" } });
  await session.wait(first.submissionId);
  const second = await session.submit({ text: "Delete a", requestId: "m2" });
  await readUntil(session, (event) => event.type === "approval:request");
  await session.approve([{ toolCallId: "call-2", approved: true, comment: "Fine." }]);
  await session.wait(second.submissionId);
  await session.rename("Notes");
  const research = await instance.createSession({ thinkingLevel: "low", tools: ["research"] });
  const third = await instance.session(research.id).submit({ text: "Research b", requestId: "m1" });
  await instance.session(research.id).wait(third.submissionId);
  const child = childOf(await streamOf(instance.session(research.id), 1), "call-3");
  return [
    { id: notes.id, runs: 2 },
    { id: research.id, runs: 1 },
    { id: child, runs: 1 },
  ];
}

/** Moving an instance's sessions to another runtime with `export` and `import`. */
export const snapshotCases: Record<string, SnapshotRuntimeCase> = {
  async "carries an instance's sessions to another runtime, which lists, configures and shows them as the first did"({
    instance,
    target,
    agent,
    script,
  }) {
    const made = await fill(instance, script);
    const { sessionIds } = await target.import(await instance.export());
    const imported = target.get(agent, instance.scope.name);
    assertEqual(
      Object.keys(sessionIds).sort(),
      made.map(({ id }) => id).sort(),
      "the sessions the import made, by their ids in the snapshot",
    );
    const idOf = (id: string) => sessionIds[id] ?? fail(`the import made no session of ${id}`);
    assertEqual(
      await imported.listSessions(),
      (await instance.listSessions()).map((info) => ({ ...info, id: idOf(info.id) })),
      "the sessions it lists",
    );
    assertEqual(await imported.usage(), await instance.usage(), "the instance's usage");
    for (const { id, runs } of made) {
      const before = instance.session(id);
      const after = imported.session(idOf(id));
      assertEqual(await after.settings(), await before.settings(), `the settings of session ${id}`);
      assertEqual(await after.usage(), await before.usage(), `the usage of session ${id}`);
      assertEqual(
        viewOf(await streamOf(after, runs)),
        viewOf(await streamOf(before, runs), sessionIds),
        `the view of session ${id}`,
      );
    }
  },

  async "keeps the submissions it carries settled, and their requestIds taken, so a retry starts nothing"({
    instance,
    target,
    agent,
    script,
  }) {
    script([fauxAssistantMessage("Hello there."), fauxAssistantMessage("Still here.")]);
    const created = await instance.createSession({ requestId: "s1" });
    const session = instance.session(created.id);
    const submitted = await session.submit({ text: "Hi", requestId: "m1" });
    const outcome = await session.wait(submitted.submissionId);
    const { sessionIds } = await target.import(await instance.export());
    const imported = target.get(agent, instance.scope.name);
    const id = sessionIds[created.id] ?? fail("the import made no session");

    assertEqual((await imported.createSession({ requestId: "s1" })).id, id, "the session a retried create returns");
    const again = imported.session(id);
    // The importing runtime may give a carried submission an id of its own, as it gives a session one.
    const retried = await again.submit({ text: "Hi", requestId: "m1" });
    assertEqual({ ...retried, submissionId: "" }, { ...submitted, submissionId: "" }, "the submission a retry returns");
    assertEqual(await again.submit({ text: "Hi", requestId: "m1" }), retried, "the submission a second retry returns");
    assertEqual(await again.wait(retried.submissionId), outcome, "the outcome of the carried submission");
    const next = await again.submit({ text: "Still there?", requestId: "m2" });
    assertEqual(await again.wait(next.submissionId), { status: "answered", text: "Still here." }, "the next answer");
  },

  async "hands the model the history it read, so the next request reads as it would have in the first runtime"({
    instance,
    target,
    agent,
    script,
    requests,
  }) {
    const made = await fill(instance, script);
    const { sessionIds } = await target.import(await instance.export());
    const imported = target.get(agent, instance.scope.name);
    for (const { id } of made.slice(0, 2)) {
      script([fauxAssistantMessage("Once more."), fauxAssistantMessage("Once more.")]);
      for (const session of [instance.session(id), imported.session(sessionIds[id]!)]) {
        const { submissionId } = await session.submit({ text: "Anything else?", requestId: "next" });
        await session.wait(submissionId);
      }
      assertEqual(requests.at(-1), requests.at(-2), `what the next request of session ${id} read`);
    }
  },

  async "carries a compaction, so the model reads its summary and the messages it kept"({
    instance,
    target,
    agent,
    script,
    requests,
  }) {
    script([
      fauxAssistantMessage("Noted the first."),
      fauxAssistantMessage("Noted the second."),
      fauxAssistantMessage("SUMMARY: the first note was about apples."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait((await session.submit({ text: long("FIRST-NOTE"), requestId: "m1" })).submissionId);
    await session.wait((await session.submit({ text: long("SECOND-NOTE"), requestId: "m2" })).submissionId);
    await session.compact();
    const compacted = (each: MotokoSession) => readUntil(each, (event) => event.type === "session:compacted");
    await compacted(session);
    const { sessionIds } = await target.import(await instance.export());
    const imported = target.get(agent, instance.scope.name).session(sessionIds[id]!);
    assertEqual(viewOf(await compacted(imported)), viewOf(await compacted(session)), "the view");

    script([fauxAssistantMessage("Apples."), fauxAssistantMessage("Apples.")]);
    for (const each of [session, imported]) {
      await each.wait((await each.submit({ text: "Which fruit?", requestId: "m3" })).submissionId);
    }
    assertEqual(requests.at(-1), requests.at(-2), "what the next request read");
    if (JSON.stringify(requests.at(-1)).includes("FIRST-NOTE"))
      fail("the model read what the summary took the place of");
  },

  async "carries a session's images by their bytes, which the other runtime keeps and gives back"({
    instance,
    target,
    agent,
    script,
    requests,
  }) {
    script([
      fauxAssistantMessage("A pixel."),
      fauxAssistantMessage("Still a pixel."),
      fauxAssistantMessage("Still a pixel."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait(
      (await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" })).submissionId,
    );
    const snapshot = await instance.export();
    const [user] = snapshot.sessions[0]?.history ?? [];
    assertEqual(user?.type === "user" ? user.images : undefined, [PIXEL], "the images the snapshot carries");
    const { sessionIds } = await target.import(snapshot);
    const imported = target.get(agent, instance.scope.name).session(sessionIds[id]!);
    const [event] = (await streamOf(imported, 1)).flatMap(({ event: each }) => (each.type === "user" ? [each] : []));
    const [image] = event?.images ?? [];
    const bytes = image === undefined ? undefined : "ref" in image ? await imported.image(image.ref) : image.data;
    assertEqual(bytes, PIXEL.data, "the bytes of the image the imported session shows");
    for (const each of [session, imported]) {
      await each.wait((await each.submit({ text: "And now?", requestId: "m2" })).submissionId);
    }
    assertEqual(requests.at(-1), requests.at(-2), "what the next request read");
  },

  async "imports nothing that runs, and an import run again makes nothing more"({
    instance,
    target,
    agent,
    script,
    ran,
    requests,
  }) {
    await fill(instance, script);
    const snapshot = await instance.export();
    const [calls, sent] = [ran.length, requests.length];
    const first = await target.import(snapshot);
    assertEqual(await target.import(snapshot), first, "what an import run again resolves");
    const imported = target.get(agent, instance.scope.name);
    assertEqual(
      (await imported.listSessions()).length,
      (await instance.listSessions()).length,
      "the sessions after two imports",
    );
    assertEqual([ran.length, requests.length], [calls, sent], "the tool calls and model requests the imports made");
  },

  async "refuses to export a session with work left, and exports nothing"({ instance, script }) {
    script([callTool("remove", { key: "a" }, "call-1"), fauxAssistantMessage("Deleted.")]);
    const { id } = await instance.createSession();
    await instance.createSession();
    await instance.session(id).submit({ text: "Delete a", requestId: "m1" });
    await readUntil(instance.session(id), (event) => event.type === "approval:request");
    await assertRejects(() => instance.export(), SessionUnsettledError, "an export while a call waits for approval");
  },

  async "refuses a value that is not a snapshot, a run that has not ended, an agent not the instance's, and an instance with a session the snapshot did not make"({
    instance,
    target,
    agent,
    script,
  }) {
    script([fauxAssistantMessage("Hello there.")]);
    const { id } = await instance.createSession();
    await instance.session(id).wait((await instance.session(id).submit({ text: "Hi", requestId: "m1" })).submissionId);
    const snapshot = await instance.export();
    const root = snapshot.sessions[0]!;
    const other = "conformance-extractor";
    for (const [what, value] of [
      ["a value of another format", { ...snapshot, format: "other" }],
      ["a later version", { ...snapshot, version: 2 }],
      [
        "a session after its child",
        { ...snapshot, sessions: [{ ...root, parent: { sessionId: "x", toolCallId: "c" }, agent: agent.kind }] },
      ],
      // A runtime would take the run up again with the next input, and run what it holds.
      [
        "a history whose run has not ended",
        { ...snapshot, sessions: [{ ...root, history: root.history.filter((entry) => entry.type !== "end") }] },
      ],
      [
        "a root session of the instance's sub-agent",
        { ...snapshot, sessions: [{ ...root, agent: "conformance-researcher" }] },
      ],
      [
        "a child session of an agent not the instance's",
        {
          ...snapshot,
          sessions: [root, { ...root, id: "child", parent: { sessionId: root.id, toolCallId: "c" }, agent: other }],
        },
      ],
    ] as const) {
      await assertRejects(() => target.import(value as never), InvalidRequestError, `an import of ${what}`);
    }
    assertEqual(
      await target.get(agent, instance.scope.name).listSessions(),
      [],
      "the sessions of the imports it refused",
    );
    await target.get(agent, instance.scope.name).createSession();
    await assertRejects(
      () => target.import(snapshot),
      InvalidRequestError,
      "an import into an instance with a session",
    );
  },
};
