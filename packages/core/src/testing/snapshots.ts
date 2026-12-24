import { getCurrentTools } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, StreamItem } from "@chia1104/motoko-wire";

import type { AgentDefinition } from "../agent.ts";
import { InvalidRequestError, SessionNotFoundError, SessionUnsettledError } from "../errors.ts";
import { withChildren } from "../history.ts";
import { IMAGE_UNAVAILABLE, ImageStoreError } from "../images.ts";
import type { JsonObject } from "../json.ts";
import type { MotokoInstance, MotokoRuntime, MotokoSession } from "../session.ts";
import { parseSnapshot } from "../snapshot.ts";
import type { ImportResult, InstanceSnapshot } from "../snapshot.ts";

import { inAnyOrder } from "./delegates.ts";
import {
  assertEqual,
  assertRejects,
  callTool,
  childOf,
  childrenOf,
  eventOf,
  fail,
  isRunEnd,
  long,
  PIXEL,
  readUntil,
  runEnds,
  show,
  showsChild,
} from "./harness.ts";
import type { AgentChange, TestImageStore } from "./harness.ts";

/**
 * A case of the snapshot suite: an instance in the runtime it is exported from, and the runtime it is imported into.
 * Every import into `target` that resolves is checked to give back what it took (`givingBack`).
 */
export interface SnapshotCase {
  /** The instance in `source`, which no other case's name. */
  readonly instance: MotokoInstance;
  readonly source: MotokoRuntime;
  readonly target: MotokoRuntime;
  /** The instance in `target` the case imports into, which holds no session and has another name than `instance`. */
  readonly imported: MotokoInstance;
  readonly agent: AgentDefinition;
  readonly ran: string[];
  script(steps: readonly FauxResponseStep[]): void;
  /** What each model request read, but its system prompt and tools, without any message's time. */
  readonly requests: readonly (readonly Message[])[];
  /** The image store both runtimes keep images in. */
  readonly images: TestImageStore;
  /**
   * Closes the target and opens it again on the same storage, with the case's agent as a deployment with `change`
   * defines it, or as the suite does without one. It resolves the new target.
   */
  redeploy(change?: AgentChange): Promise<MotokoRuntime>;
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
    if (event.type === "tool:update" && event.children !== undefined && ids !== undefined) {
      return {
        ...event,
        children: event.children.map((child) => ({ ...child, sessionId: ids[child.sessionId] ?? "" })),
      };
    }
    return event;
  });
  return foldEvents(events);
}

const streamOf = (session: MotokoSession, runs: number) => readUntil(session, runEnds(runs));

/** Submits `text` to `session` and waits for how it settles. */
const turn = async (session: MotokoSession, text: string, requestId: string) =>
  session.wait((await session.submit({ text, requestId })).submissionId);

/**
 * Gives each of `sessions` the same next input, which the model answers alike, and checks that the model read the same
 * of each: what it read before the move, the system prompt and tools apart.
 */
async function readAlike(
  { script, requests }: Pick<SnapshotCase, "script" | "requests">,
  sessions: readonly MotokoSession[],
  what: string,
): Promise<void> {
  script(sessions.map(() => fauxAssistantMessage("Once more.")));
  for (const session of sessions) await turn(session, "Anything else?", "next");
  assertEqual(requests.at(-1), requests.at(-2), what);
}

/**
 * What a snapshot carries, as any export of the same sessions gives it: its sessions, with each session and each child
 * a history names by the id `ids` maps it to. It leaves out when the snapshot was exported and which instance it is of.
 */
function carriedBy(snapshot: InstanceSnapshot, ids: Readonly<Record<string, string>> = {}) {
  const mapped = new Map(Object.entries(ids));
  const idOf = (id: string) => mapped.get(id) ?? id;
  return snapshot.sessions.map((session) => ({
    ...session,
    id: idOf(session.id),
    ...(session.parent !== undefined && { parent: { ...session.parent, sessionId: idOf(session.parent.sessionId) } }),
    history: withChildren(session.history, mapped),
  }));
}

/**
 * Checks that each child session of `snapshot` is named by the one delegate's entry of the call that made it, in the
 * session that owns it: what an import gives a child its new id by. A round trip alone misses a link the first export
 * lost.
 */
function assertLinked(snapshot: InstanceSnapshot, what: string): void {
  const sessions = new Map(snapshot.sessions.map((session) => [session.id, session]));
  for (const { id, parent } of snapshot.sessions) {
    if (parent === undefined) continue;
    const history = sessions.get(parent.sessionId)?.history ?? [];
    const calls = history.flatMap((entry) =>
      entry.type === "delegate" && entry.children.some(({ sessionId }) => sessionId === id) ? [entry.toolCallId] : [],
    );
    assertEqual(calls, [parent.toolCallId], `the delegates' calls in ${what} that name child session ${id}`);
  }
}

/**
 * `runtime`, with every import into an instance of it checked to give back what it took: once the import resolves, an
 * export of the instance holds what the snapshot held, each session by the id the import gave it, and both link every
 * child session to its delegate's call (`assertLinked`). So a runtime that loses or changes anything of a history, a
 * setting or a submission as it imports or exports fails whichever case carries it, whatever else the case checks.
 */
export function givingBack(runtime: MotokoRuntime): MotokoRuntime {
  const checked = (instance: MotokoInstance): MotokoInstance => {
    const importing = async (snapshot: InstanceSnapshot): Promise<ImportResult> => {
      const result = await instance.import(snapshot);
      const exported = await instance.export();
      assertLinked(snapshot, "the snapshot");
      assertLinked(exported, "an export of the instance the snapshot was imported into");
      assertEqual(
        carriedBy(exported),
        carriedBy(snapshot, result.sessionIds),
        "what an export of the instance an import made gives back",
      );
      return result;
    };
    // The instance's own `import` is the one checked.
    return new Proxy(instance, {
      get: (target, key) => (Reflect.get(target, key, target) === target.import ? importing : bound(target, key)),
    });
  };
  return new Proxy(runtime, {
    get(target, key) {
      if (key === "get") return (...args: Parameters<MotokoRuntime["get"]>) => checked(target.get(...args));
      return bound(target, key);
    },
  });
}

/** `target`'s property `key`, a method bound to `target`. */
function bound(target: object, key: string | symbol): unknown {
  const value: unknown = Reflect.get(target, key, target);
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
}

/** An export of `instance` once its sessions have no work left, as an app retries one that found some. */
async function settledExport(instance: MotokoInstance): Promise<InstanceSnapshot> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await instance.export();
    } catch (error) {
      if (!(error instanceof SessionUnsettledError) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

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
    // A key an object takes as its prototype, which a runtime keeps as any other, nested as well.
    metadata: JSON.parse('{"project":"p","nested":{"__proto__":"x","keep":1}}') as JsonObject,
  });
  const session = instance.session(notes.id);
  const first = await session.submit({
    text: "What is a?",
    requestId: "m1",
    metadata: { from: "test" },
    details: { files: [{ name: "a.txt" }] },
  });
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
    imported,
    script,
  }) {
    const made = await fill(instance, script);
    const { sessionIds } = await imported.import(await instance.export());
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

  async "gives back what it imported: an export of the instance holds what the snapshot held"({
    instance,
    imported,
    script,
  }) {
    const made = await fill(instance, script);
    script([callTool("snapshot", {}, "call-4"), fauxAssistantMessage("A dot.")]);
    const session = instance.session(made[0]!.id);
    const { submissionId } = await session.submit({ text: "What is on screen?", images: [PIXEL], requestId: "m3" });
    await session.wait(submissionId);
    // `imported` checks what an export gives back once the import resolves, as it does for every case.
    await imported.import(await instance.export());
  },

  async "carries the tiers an input gated with the input in its history, which the other runtime keeps"({
    instance,
    imported,
    script,
  }) {
    script([fauxAssistantMessage("Hello.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({
      text: "Hi",
      requestId: "m1",
      requiresApproval: { add: ["write"] },
    });
    await session.wait(submissionId);
    const snapshot = await instance.export();
    const user = snapshot.sessions[0]?.history.find((entry) => entry.type === "user");
    assertEqual(user?.type === "user" ? user.requiresApproval : undefined, { add: ["write"] }, "the input's rule");
    // `imported` checks what an export gives back once the import resolves, as it does for every case.
    await imported.import(snapshot);
  },

  async "carries a continue's requiresApproval in its history, which a continue after the move carries on"({
    instance,
    imported,
    script,
    ran,
  }) {
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("lookup", { key: "b" }, "look-2"),
      callTool("lookup", { key: "c" }, "look-3"),
    ]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Look up a, b and c", requestId: "m1" });
    await readUntil(session, isRunEnd);
    await session.continue({ requestId: "c1", requiresApproval: { add: ["read"] } });
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "look-2");
    await session.approve([{ toolCallId: "look-2", approved: true }]);
    await readUntil(session, runEnds(2));
    const snapshot = await instance.export();
    const continued = snapshot.sessions[0]?.history.find((entry) => entry.type === "continue");
    assertEqual(
      continued?.type === "continue" ? continued.requiresApproval : undefined,
      { add: ["read"] },
      "the continue's rule",
    );

    // `imported` checks what an export gives back once the import resolves, as it does for every case.
    const { sessionIds } = await imported.import(snapshot);
    const moved = imported.session(sessionIds[id]!);
    await moved.continue({ requestId: "c2" });
    const ends = runEnds(3);
    const items = await readUntil(
      moved,
      (event) => (event.type === "approval:request" && event.toolCallId === "look-3") || ends(event),
    );
    assertEqual(items.at(-1)?.event.type, "approval:request", "what the moved continue's call waits for");
    assertEqual(ran, ["lookup a", "lookup b"], "what ran before the third decision");
    await moved.approve([{ toolCallId: "look-3", approved: true }]);
    await readUntil(moved, runEnds(3));
    assertEqual(ran, ["lookup a", "lookup b", "lookup c"], "what the tools ran");
  },

  async "gates the continues after the move as the runs they carry on gated, whose input came with requiresApproval"({
    instance,
    imported,
    script,
    ran,
  }) {
    script([
      callTool("lookup", { key: "a" }, "look-1"),
      callTool("lookup", { key: "b" }, "look-2"),
      callTool("lookup", { key: "c" }, "look-3"),
      callTool("lookup", { key: "d" }, "look-4"),
      fauxAssistantMessage("Done."),
      callTool("lookup", { key: "e" }, "look-5"),
      fauxAssistantMessage("Fine."),
    ]);
    const { id } = await instance.createSession({ maxTurns: 1 });
    const session = instance.session(id);
    await session.submit({ text: "Look up a, b, c and d", requestId: "m1", requiresApproval: { add: ["read"] } });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.approve([{ toolCallId: "look-1", approved: true }]);
    await readUntil(session, isRunEnd);
    await session.continue({ requestId: "c1" });
    await readUntil(session, (event) => event.type === "approval:request" && event.toolCallId === "look-2");
    await session.approve([{ toolCallId: "look-2", approved: true }]);
    await readUntil(session, runEnds(2));

    const { sessionIds } = await imported.import(await instance.export());
    const moved = imported.session(sessionIds[id]!);
    await moved.continue({ requestId: "c2" });
    const ends = runEnds(3);
    const items = await readUntil(
      moved,
      (event) => (event.type === "approval:request" && event.toolCallId === "look-3") || ends(event),
    );
    assertEqual(items.at(-1)?.event.type, "approval:request", "what the moved continue's call waits for");
    assertEqual(ran, ["lookup a", "lookup b"], "what ran before the third decision");
    await moved.approve([{ toolCallId: "look-3", approved: true }]);
    await readUntil(moved, runEnds(3));
    await moved.configure({ maxTurns: 2 });
    await moved.continue({ requestId: "c3" });
    await readUntil(moved, (event) => event.type === "approval:request" && event.toolCallId === "look-4");
    // A message queued behind the run starts a run of its own once it answers, which gates nothing of the earlier runs'.
    await moved.submit({ text: "Look up e", requestId: "m2" });
    await moved.approve([{ toolCallId: "look-4", approved: true }]);
    const later = await readUntil(moved, runEnds(5));
    assertEqual(
      later.flatMap(({ event }) => (event.type === "approval:request" ? [event.toolCallId] : [])),
      ["look-1", "look-2", "look-3", "look-4"],
      "the calls that waited",
    );
    assertEqual(ran, ["lookup a", "lookup b", "lookup c", "lookup d", "lookup e"], "what the tools ran");
  },

  async "carries a decision autoApprove made, which no question came before"({ instance, imported, script, ran }) {
    script([callTool("remove", { key: "auto" }, "call-1"), fauxAssistantMessage("Removed.")]);
    const { id } = await instance.createSession();
    const { submissionId } = await instance.session(id).submit({ text: "Remove it", requestId: "m1" });
    await instance.session(id).wait(submissionId);
    assertEqual(ran, ["remove auto"], "what the tools ran");
    const snapshot = await instance.export();
    const history = snapshot.sessions[0]?.history ?? [];
    assertEqual(
      history.flatMap((entry) => (entry.type === "approval" || entry.type === "decision" ? [entry] : [])),
      [{ type: "decision", toolCallId: "call-1", approved: true, auto: true }],
      "the call's question and decision",
    );
    // `imported` checks what an export gives back once the import resolves, as it does for every case.
    await imported.import(snapshot);
  },

  async "keeps a call's details as its tool gave them, also ones that name a session as a delegate's do"({
    instance,
    imported,
    script,
  }) {
    const named = await instance.createSession();
    const { id } = await instance.createSession();
    script([callTool("ticket", { key: named.id }, "call-1"), fauxAssistantMessage("Opened.")]);
    const session = instance.session(id);
    await turn(session, "Open a ticket", "m1");
    const { sessionIds } = await imported.import(await instance.export());
    const detailsOf = async (each: MotokoSession) => eventOf(await streamOf(each, 1), "tool:end")?.details;
    const details = { sessionId: named.id, agent: "support", order: 42 };
    assertEqual(await detailsOf(session), details, "the details of the call before the move");
    assertEqual(await detailsOf(imported.session(sessionIds[id]!)), details, "the details of the call after it");
  },

  async "carries the states a session's tools keep, which its tools in the other runtime read and change, and none for a session without"({
    instance,
    imported,
    script,
    requests,
  }) {
    const { id } = await instance.createSession();
    await instance.createSession();
    const open = (key: string) => script([callTool("ticket", { key }, `t-${key}`), fauxAssistantMessage("Opened.")]);
    open("a");
    await turn(instance.session(id), "Open a", "m1");
    const snapshot = await instance.export();
    assertEqual(
      snapshot.sessions.map(({ state }) => state),
      [{ tickets: ["a"] }, undefined],
      "the states the snapshot holds",
    );
    const { sessionIds } = await imported.import(snapshot);
    const moved = imported.session(sessionIds[id]!);
    open("b");
    await turn(moved, "Open b", "m2");
    open("c");
    await turn(moved, "Open c", "m3");
    if (!show(requests.at(-1)).includes("ticket for c, after a and b")) {
      fail(`the call after the move read ${show(requests.at(-1))}`);
    }
  },

  async "keeps the submissions it carries settled, and their requestIds taken, so a retry starts nothing"({
    instance,
    imported,
    script,
  }) {
    script([
      fauxAssistantMessage("Hello there."),
      fauxAssistantMessage("Hello again."),
      fauxAssistantMessage("Still here."),
    ]);
    const created = await instance.createSession({ requestId: "s1" });
    const session = instance.session(created.id);
    const submitted = await session.submit({ text: "Hi", requestId: "m1" });
    const outcome = await session.wait(submitted.submissionId);
    // A key an object takes as its prototype, which a runtime must keep as any other.
    const odd = await session.submit({ text: "Hi again", requestId: "__proto__" });
    const oddOutcome = await session.wait(odd.submissionId);
    // A submit returns the title the session had as it admitted the input, which a rename since does not change.
    await session.rename("Greetings");
    const { sessionIds } = await imported.import(await instance.export());
    const id = sessionIds[created.id] ?? fail("the import made no session");

    assertEqual((await imported.createSession({ requestId: "s1" })).id, id, "the session a retried create returns");
    const again = imported.session(id);
    // The importing runtime may give a carried submission an id of its own, as it gives a session one.
    const retried = await again.submit({ text: "Hi", requestId: "m1" });
    assertEqual({ ...retried, submissionId: "" }, { ...submitted, submissionId: "" }, "the submission a retry returns");
    assertEqual(await again.submit({ text: "Hi", requestId: "m1" }), retried, "the submission a second retry returns");
    assertEqual(await again.wait(retried.submissionId), outcome, "the outcome of the carried submission");
    const oddRetried = await again.submit({ text: "Hi again", requestId: "__proto__" });
    assertEqual(
      { ...oddRetried, submissionId: "" },
      { ...odd, submissionId: "" },
      "the submission a retry of __proto__ returns",
    );
    assertEqual(await again.wait(oddRetried.submissionId), oddOutcome, "the outcome of the submission of __proto__");
    const next = await again.submit({ text: "Still there?", requestId: "m2" });
    assertEqual(await again.wait(next.submissionId), { status: "answered", text: "Still here." }, "the next answer");
  },

  async "hands the model the history it read, so the next request reads as it would have in the first runtime"({
    instance,
    imported,
    script,
    requests,
  }) {
    const made = await fill(instance, script);
    const { sessionIds } = await imported.import(await instance.export());
    for (const { id } of made.slice(0, 2)) {
      const sessions = [instance.session(id), imported.session(sessionIds[id]!)];
      await readAlike({ script, requests }, sessions, `what the next request of session ${id} read`);
    }
  },

  async "carries a compaction, so the model reads its summary and the messages it kept"({
    instance,
    imported: home,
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
    await turn(session, long("FIRST-NOTE"), "m1");
    await turn(session, long("SECOND-NOTE"), "m2");
    await session.compact();
    const compacted = (each: MotokoSession) => readUntil(each, (event) => event.type === "session:compacted");
    await compacted(session);
    const snapshot = await instance.export();
    const { sessionIds } = await home.import(snapshot);
    const imported = home.session(sessionIds[id]!);
    assertEqual(viewOf(await compacted(imported)), viewOf(await compacted(session)), "the view");
    await readAlike({ script, requests }, [session, imported], "what the next request read");
    if (JSON.stringify(requests.at(-1)).includes("FIRST-NOTE"))
      fail("the model read what the summary took the place of");
  },

  async "carries a session's images by their bytes, which the other runtime keeps and gives back"({
    instance,
    imported: home,
    script,
    requests,
  }) {
    script([fauxAssistantMessage("A pixel.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait(
      (await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" })).submissionId,
    );
    const snapshot = await instance.export();
    const [user] = snapshot.sessions[0]?.history ?? [];
    assertEqual(user?.type === "user" ? user.images : undefined, [PIXEL], "the images the snapshot carries");
    const { sessionIds } = await home.import(snapshot);
    const imported = home.session(sessionIds[id]!);
    const [event] = (await streamOf(imported, 1)).flatMap(({ event: each }) => (each.type === "user" ? [each] : []));
    const [image] = event?.images ?? [];
    const bytes = image === undefined ? undefined : "ref" in image ? await imported.image(image.ref) : image.data;
    assertEqual(bytes, PIXEL.data, "the bytes of the image the imported session shows");
    await readAlike({ script, requests }, [session, imported], "what the next request read");
  },

  async "carries an image its store no longer holds as missing, so the model reads that an image was there"({
    instance,
    imported,
    script,
    requests,
    images,
  }) {
    script([fauxAssistantMessage("A pixel.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait((await session.submit({ text: "", images: [PIXEL], requestId: "m1" })).submissionId);
    // The app deleted the image, as it may any object of its store.
    images.objects.clear();
    const snapshot = await instance.export();
    const [user] = snapshot.sessions[0]?.history ?? [];
    const [carried] = (user?.type === "user" ? user.images : undefined) ?? [];
    if (carried === undefined || !("missing" in carried))
      fail(`the image the snapshot carries: ${JSON.stringify(carried)}`);
    const { sessionIds } = await imported.import(snapshot);
    await readAlike({ script, requests }, [session, imported.session(sessionIds[id]!)], "what the next request read");
    if (!JSON.stringify(requests.at(-1)).includes(IMAGE_UNAVAILABLE)) fail("the model read nothing of the image");
  },

  async "imports a snapshot of many sessions with long histories"({ instance, imported, script }) {
    script([fauxAssistantMessage("Hello there.")]);
    const { id } = await instance.createSession();
    await turn(instance.session(id), "Hi", "m1");
    const snapshot = await instance.export();
    const [one] = snapshot.sessions;
    if (one === undefined) fail("the export holds no session");
    // 50 sessions of 40 turns each, every one the turn the first runtime ran.
    const sessions = Array.from({ length: 50 }, (_session, at) => ({
      ...one,
      id: `many-${at}`,
      history: Array.from({ length: 40 }, () => one.history).flat(),
      submissions: [],
    }));
    const { sessionIds } = await imported.import({ ...snapshot, sessions });
    assertEqual((await imported.listSessions()).length, sessions.length, "the sessions the import made");
    const last = (await imported.export()).sessions.find((session) => session.id === sessionIds["many-49"]);
    assertEqual(last?.history.length, sessions[49]!.history.length, "the history of the last session");
  },

  async "imports nothing that runs, and an import run again makes nothing more"({
    instance,
    imported,
    script,
    ran,
    requests,
  }) {
    await fill(instance, script);
    const snapshot = await instance.export();
    const [calls, sent] = [ran.length, requests.length];
    const first = await imported.import(snapshot);
    assertEqual(await imported.import(snapshot), first, "what an import run again resolves");
    assertEqual(
      (await imported.listSessions()).length,
      (await instance.listSessions()).length,
      "the sessions after two imports",
    );
    assertEqual([ran.length, requests.length], [calls, sent], "the tool calls and model requests the imports made");
  },

  async "pairs each call with its own result when two replies call with one id"({
    instance,
    imported: home,
    script,
    requests,
  }) {
    script([
      callTool("lookup", { key: "a" }, "call-1"),
      fauxAssistantMessage("Apples."),
      callTool("lookup", { key: "b" }, "call-1"),
      fauxAssistantMessage("Bananas."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "What is a?", "m1");
    await turn(session, "What is b?", "m2");
    const { sessionIds } = await home.import(await instance.export());
    const imported = home.session(sessionIds[id]!);
    await readAlike({ script, requests }, [session, imported], "what the next request read");
  },

  async "tells a delegate's call from a later call with its id, whatever that call's details name"({
    instance,
    imported: home,
    script,
    requests,
  }) {
    script([
      callTool("research", { task: "Look into b" }, "same"),
      fauxAssistantMessage("b is for bananas."),
      fauxAssistantMessage("Research says bananas."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "Research b", "m1");
    const child = childOf(await streamOf(session, 1), "same");
    // A model may give a later call an earlier call's id, and a tool's details may name any session.
    script([callTool("ticket", { key: child }, "same"), fauxAssistantMessage("Opened.")]);
    await turn(session, "Open a ticket about it", "m2");
    const { sessionIds } = await home.import(await instance.export());
    const imported = home.session(sessionIds[id]!);
    const items = await streamOf(imported, 2);
    assertEqual(
      items.flatMap(({ event }) => (event.type === "tool:update" ? (event.children ?? []) : [])),
      [{ key: "conformance-researcher", sessionId: sessionIds[child], agent: "conformance-researcher" }],
      "the child the delegate's call shows after the move, by its new id",
    );
    assertEqual(
      items.flatMap(({ event }) => (event.type === "tool:end" ? [event.details] : [])),
      [undefined, { sessionId: child, agent: "support", order: 42 }],
      "the details of the calls after the move, the ticket's as they were",
    );
    await readAlike({ script, requests }, [session, imported], "what the next request read");
  },

  async "links each delegate's call to the child it made, also a later call the model gave the same id"({
    instance,
    imported: home,
    script,
    requests,
  }) {
    script([
      callTool("research", { task: "Look into a" }, "same"),
      fauxAssistantMessage("a is for apples."),
      fauxAssistantMessage("Research says apples."),
      callTool("research", { task: "Look into b" }, "same"),
      fauxAssistantMessage("b is for bananas."),
      fauxAssistantMessage("Research says bananas."),
      // A deferred call given the id too, which nobody answers in time.
      callTool("ask_briefly", { question: "Anyone?" }, "same"),
      fauxAssistantMessage("Nobody answered."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "Research a", "m1");
    await turn(session, "Research b", "m2");
    await turn(session, "Ask around", "m3");
    const { sessionIds } = await home.import(await instance.export());
    const imported = home.session(sessionIds[id]!);
    const childrenShown = async (each: MotokoSession) =>
      (await streamOf(each, 3)).flatMap(({ event }) =>
        event.type === "tool:update" ? (event.children ?? []).map(({ sessionId }) => sessionId) : [],
      );
    const [first, second] = await childrenShown(session);
    assertEqual(
      await childrenShown(imported),
      [sessionIds[first!], sessionIds[second!]],
      "the children the delegates' calls name after the move",
    );
    await readAlike({ script, requests }, [session, imported], "what the next request read");
  },

  async "links a delegate's call to each child session its tasks ran in, and keeps the details finish gave"({
    instance,
    imported: home,
    script,
    requests,
  }) {
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      ...inAnyOrder({
        "Apples: Which?": fauxAssistantMessage("Red ones."),
        "Bananas: Which?": fauxAssistantMessage("Ripe ones."),
        "Doubt: Which?": callTool("answer", { doubt: "All." }, "a-1"),
      }),
      fauxAssistantMessage("Both."),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "Which fruit?", "m1");
    const before = await streamOf(session, 1);
    const { sessionIds } = await home.import(await instance.export());
    const imported = home.session(sessionIds[id]!);
    const after = await streamOf(imported, 1);
    assertEqual(
      childrenOf(after, "c-1"),
      childrenOf(before, "c-1").map((child) => ({ ...child, sessionId: sessionIds[child.sessionId] })),
      "the children the call shows after the move",
    );
    assertEqual(eventOf(after, "tool:end")?.details, { answers: 3 }, "the details of the call after the move");
    assertEqual(await imported.usage(), await session.usage(), "the usage of the session and its children");
    await readAlike({ script, requests }, [session, imported], "what the next request read");
  },

  async "links a delegate's call that an abort cut off to the child it made"({ instance, imported, script }) {
    script([callTool("research", { task: "Wait" }, "d-1"), callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Research", requestId: "m1" });
    const childId = childOf(await readUntil(session, showsChild), "d-1");
    const child = instance.session(childId);
    await readUntil(child, (event) => event.type === "tool:start");
    await session.abort();
    await readUntil(session, isRunEnd);
    await readUntil(child, isRunEnd);
    const snapshot = await settledExport(instance);
    // The call never got its sub-agent's answer, and its child session is still the instance's.
    assertEqual(
      snapshot.sessions.find((each) => each.id === id)?.history.filter((entry) => entry.type === "delegate"),
      [
        {
          type: "delegate",
          toolCallId: "d-1",
          children: [{ key: "conformance-researcher", sessionId: childId, agent: "conformance-researcher" }],
        },
      ],
      "the delegate's entry of the call the abort cut off",
    );
    const { sessionIds } = await imported.import(snapshot);
    assertEqual(
      childOf(await streamOf(imported.session(sessionIds[id]!), 1), "d-1"),
      sessionIds[childId],
      "the child the call names after the move",
    );
  },

  async "carries no submission of a child session, whose delegate's call gave it its input"({
    instance,
    imported,
    script,
  }) {
    await fill(instance, script);
    const snapshot = await instance.export();
    // A runtime names that input by a requestId of its own, which no call of the app's ever names.
    assertEqual(
      snapshot.sessions.flatMap((session) => (session.parent === undefined ? [] : [session.submissions])),
      [[]],
      "the submissions of the child session",
    );
    await imported.import(snapshot);
  },

  async "settles an export while a run that started as it exported goes on, and never waits for that run"({
    instance,
    script,
    images,
  }) {
    script([fauxAssistantMessage("A pixel.")]);
    const first = instance.session((await instance.createSession()).id);
    await first.wait((await first.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" })).submissionId);
    const second = instance.session((await instance.createSession()).id);
    script([callTool("wait", {}, "w-1")]);
    // An input arrives for the second session as the export reads the first's image, and its run waits in a tool
    // that never ends.
    images.beforeGet = async () => {
      await second.submit({ text: "Wait", requestId: "m1" });
      await readUntil(second, (event) => event.type === "tool:start");
    };
    const exported = instance.export().then(
      (snapshot) => parseSnapshot(snapshot).sessions.length,
      (error: unknown) => error,
    );
    const waited = new Promise<"waited">((resolve) => setTimeout(resolve, 2_000, "waited"));
    const outcome = await Promise.race([exported, waited]);
    await second.abort();
    // The sessions as they were, or a refusal: the app runs the export again once it sends the instance nothing.
    if (outcome !== 2 && !(outcome instanceof SessionUnsettledError)) {
      fail(`the export while the run goes on: ${String(outcome)}`);
    }
  },

  async "makes nothing of a snapshot without sessions, which an instance with a session still refuses"({
    instance,
    imported,
  }) {
    const empty = await instance.export();
    assertEqual(empty.sessions, [], "the sessions of an instance that made none");
    assertEqual(await imported.import(empty), { sessionIds: {} }, "an import of it");
    assertEqual(await imported.listSessions(), [], "the sessions the instance holds then");
    await imported.createSession();
    await assertRejects(
      () => imported.import(empty),
      InvalidRequestError,
      "an import of it into an instance with a session",
    );
  },

  async "carries the answer a continue after an answer round gave the model, which reads it after the move"({
    source,
    target,
    script,
    requests,
  }) {
    const extractor = "conformance-extractor";
    const instance = source.get(extractor, crypto.randomUUID());
    const home = target.get(extractor, crypto.randomUUID());
    const answer = fauxToolCall("answer", { vendor: "Acme", amount: 12 }, { id: "a-1" });
    script([fauxAssistantMessage(answer, { stopReason: "toolUse" })]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "Extract it", "m1");
    // A continue after an answer round has nothing to answer.
    await session.wait((await session.continue({ requestId: "c1" })).submissionId);
    const { sessionIds } = await home.import(await instance.export());
    await readAlike({ script, requests }, [session, home.session(sessionIds[id]!)], "what the next request read");
  },

  async "carries submissions whatever their requestIds, in requestId order"({ instance, imported, script }) {
    script(["One.", "Two.", "Three.", "Four."].map((text) => fauxAssistantMessage(text)));
    const { id } = await instance.createSession();
    const session = instance.session(id);
    // A key of an integer, which an object puts before the others.
    for (const requestId of ["10", "2", "a", "1"]) await turn(session, `Message ${requestId}`, requestId);
    const snapshot = await instance.export();
    assertEqual(
      snapshot.sessions[0]?.submissions.map(({ requestId }) => requestId),
      ["1", "10", "2", "a"],
      "the submissions the snapshot carries",
    );
    await imported.import(snapshot);
  },

  async "carries a run that a continue started with the input a failed run left waiting"({
    instance,
    imported: home,
    script,
    requests,
  }) {
    script([callTool("remove", { key: "a" }, "call-1"), fauxAssistantMessage("Noted.")]);
    const { id } = await instance.createSession({ maxTurns: 1, requiresApproval: ["write"] });
    const session = instance.session(id);
    await session.submit({ text: "Delete a", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.submit({ text: "And note it", requestId: "m2" });
    await session.approve([{ toolCallId: "call-1", approved: true }]);
    // The run ends at its turn limit, and leaves the input that queued behind it for the continue.
    await readUntil(session, runEnds(1));
    await session.wait((await session.continue({ requestId: "c1" })).submissionId);
    // A continue after an answer has nothing to answer.
    await session.wait((await session.continue({ requestId: "c2" })).submissionId);
    const { sessionIds } = await home.import(await instance.export());
    const imported = home.session(sessionIds[id]!);
    assertEqual(viewOf(await streamOf(imported, 3)), viewOf(await streamOf(session, 3)), "the view");
    await readAlike({ script, requests }, [session, imported], "what the next request read");
  },

  async "keeps an ask an ask: a retry of it returns what it did, and its withdraw is refused as before"({
    instance,
    imported,
    script,
  }) {
    script([fauxAssistantMessage("Because.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const replyTo = { scope: instance.scope, sessionId: id, toolCallId: "ask-1", token: "t".repeat(32) };
    const asked = await session.submit({ text: "Why?", requestId: "a1", replyTo });
    const outcome = await session.wait(asked.submissionId);
    const refused = (each: MotokoSession, submissionId: string, when: string) =>
      assertRejects(() => each.withdraw(submissionId), InvalidRequestError, `a withdraw of the ask ${when}`);
    await refused(session, asked.submissionId, "before the move");
    // The export waits for the ask's answer to reach its asker.
    const { sessionIds } = await imported.import(await settledExport(instance));
    const again = imported.session(sessionIds[id]!);
    const retried = await again.submit({ text: "Why?", requestId: "a1", replyTo });
    assertEqual({ ...retried, submissionId: "" }, { ...asked, submissionId: "" }, "what a retry of the ask returns");
    assertEqual(await again.wait(retried.submissionId), outcome, "the outcome of the ask");
    await refused(again, retried.submissionId, "after the move");
  },

  async "keeps a tool a session removed out of it once the agent it moved to, which lacked the tool, has it again"({
    instance,
    imported,
    agent,
    script,
    ran,
    redeploy,
  }) {
    const { id } = await instance.createSession({ tools: { remove: ["report"] } });
    const snapshot = await instance.export();
    const { sessionIds } = await (
      await redeploy({ remove: ["report"] })
    )
      .get(agent.kind, imported.scope.name)
      .import(snapshot);
    const restored = (await redeploy()).get(agent.kind, imported.scope.name).session(sessionIds[id]!);
    assertEqual((await restored.settings()).tools?.includes("report"), false, "whether the session lists report");

    const offered: boolean[] = [];
    script([
      (...args) => {
        offered.push(getCurrentTools(args[0].messages).some((tool) => tool.name === "report"));
        const step = callTool("report", {}, "call-1");
        return typeof step === "function" ? step(...args) : step;
      },
      fauxAssistantMessage("Could not."),
    ]);
    await restored.submit({ text: "Report", requestId: "m1" });
    const items = await readUntil(restored, isRunEnd);
    assertEqual(offered, [false], "whether the model was offered report");
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the end of the call of report");
    assertEqual(ran, [], "what the tools ran");
  },

  async "binds an instance to the snapshot it imported: imports that race make its sessions once, and another snapshot is refused"({
    instance,
    imported,
    script,
  }) {
    script([fauxAssistantMessage("Hello there."), fauxAssistantMessage("Still here.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "Hi", "m1");
    const first = await instance.export();
    const results = await Promise.allSettled([imported.import(first), imported.import(first), imported.import(first)]);
    const made = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    if (made.length === 0) fail("every import that raced failed");
    for (const result of made) assertEqual(result, made[0], "what an import that raced resolves");
    assertEqual(
      (await imported.listSessions()).map((info) => info.id),
      [made[0]!.sessionIds[id]],
      "the sessions after imports that raced",
    );

    await turn(session, "Still there?", "m2");
    const later = await instance.export();
    await assertRejects(() => imported.import(later), InvalidRequestError, "an import of a later snapshot");
    assertEqual(
      (await imported.export()).sessions.map((each) => each.history.filter(({ type }) => type === "user").length),
      [1],
      "the inputs of the session after the later snapshot was refused",
    );
    assertEqual(await imported.import(first), made[0], "what the first snapshot imported again resolves");
  },

  async "lets one of two snapshots that race into an instance land, and leaves nothing of the other"({
    instance,
    imported,
    script,
  }) {
    script([fauxAssistantMessage("Hello there."), fauxAssistantMessage("Still here.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "Hi", "m1");
    const first = await instance.export();
    await turn(session, "Still there?", "m2");
    const later = await instance.export();
    const [one, other] = await Promise.allSettled([imported.import(first), imported.import(later)]);
    const landed = [one, other].flatMap((result, index) =>
      result.status === "fulfilled" ? [{ snapshot: index === 0 ? first : later, made: result.value }] : [],
    );
    assertEqual(landed.length, 1, "the imports of two snapshots that landed");
    const refused = [one, other].find((result) => result.status === "rejected");
    if (!(refused?.reason instanceof InvalidRequestError)) fail(`the other import: ${String(refused?.reason)}`);
    const { snapshot, made } = landed[0]!;
    assertEqual(
      (await imported.listSessions()).map((info) => info.id),
      [made.sessionIds[id]],
      "the sessions after the imports",
    );
    assertEqual(
      (await imported.export()).sessions.map((each) => each.history.length),
      snapshot.sessions.map((each) => each.history.length),
      "the history of the snapshot that landed",
    );
    assertEqual(await imported.import(snapshot), made, "what the snapshot that landed imported again resolves");
  },

  async "leaves nothing of an import that failed, so another snapshot imports in its place"({
    instance,
    imported,
    script,
    images,
  }) {
    script([
      callTool("research", { task: "Look into b" }, "call-1"),
      fauxAssistantMessage("b is for bananas."),
      fauxAssistantMessage("Research says bananas."),
    ]);
    const { id } = await instance.createSession({ requestId: "s1" });
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Research b", images: [PIXEL], requestId: "m1" });
    await session.wait(submissionId);
    const child = childOf(await streamOf(session, 1), "call-1");
    const snapshot = await instance.export();

    images.failPuts = 99;
    await assertRejects(
      () => imported.import(snapshot),
      ImageStoreError,
      "an import whose image the store cannot keep",
    );
    images.failPuts = 0;
    assertEqual(await imported.listSessions(), [], "the sessions of the import that failed");
    assertEqual((await imported.export()).sessions, [], "an export of the import that failed");

    await session.rename("Research");
    const { sessionIds } = await imported.import(await instance.export());
    assertEqual(
      (await imported.listSessions()).map((info) => info.id),
      [sessionIds[id]],
      "the sessions once another snapshot imported",
    );
    assertEqual((await imported.createSession({ requestId: "s1" })).id, sessionIds[id], "a retried create");
    // A history names its child by the id the import gave it.
    parseSnapshot(await imported.export());
    for (const each of [id, child]) {
      assertEqual(
        viewOf(await streamOf(imported.session(sessionIds[each]!), 1)),
        viewOf(await streamOf(instance.session(each), 1), sessionIds),
        `the view of session ${each}`,
      );
    }
  },

  async "refuses an import that finds a session in the instance as it writes, and writes nothing of it"({
    instance,
    imported,
    script,
    images,
  }) {
    script([fauxAssistantMessage("Hello there.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.wait((await session.submit({ text: "Hi", images: [PIXEL], requestId: "m1" })).submissionId);
    const snapshot = await instance.export();
    // The import puts the image once it found the instance empty, and writes its sessions after. The app keeps an
    // instance from being written while it imports; a session that landed before the write still refuses it.
    let created: string | undefined;
    images.beforePut = async () => {
      created = (await imported.createSession()).id;
    };
    await assertRejects(() => imported.import(snapshot), InvalidRequestError, "an import that finds a session");
    if (created === undefined) fail("the import put no image");
    assertEqual(
      (await imported.listSessions()).map((info) => info.id),
      [created],
      "the sessions after the import was refused",
    );
  },

  async "gives the sessions of an import ids that no deleted session had"({ instance, imported, script }) {
    script([fauxAssistantMessage("Hello there.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await turn(session, "Hi", "m1");
    const snapshot = await instance.export();
    const deleted = (await imported.import(snapshot)).sessionIds[id]!;
    await imported.session(deleted).delete();
    const { sessionIds } = await imported.import(snapshot);
    if (sessionIds[id] === deleted) fail(`an import gave its session the id of the deleted session ${deleted}`);
    await assertRejects(
      () => imported.session(deleted).rename("Stale"),
      SessionNotFoundError,
      "a rename of the deleted session",
    );
    assertEqual(
      (await imported.listSessions()).map((info) => info.id),
      [sessionIds[id]],
      "the sessions after the import that followed the delete",
    );
  },

  async "refuses to import a snapshot into an instance that holds part of its sessions"({ instance, imported }) {
    const one = await instance.createSession();
    const other = await instance.createSession();
    const snapshot = await instance.export();
    const { sessionIds } = await imported.import(snapshot);
    await imported.session(sessionIds[one.id]!).delete();
    await assertRejects(
      () => imported.import(snapshot),
      InvalidRequestError,
      "an import into an instance that holds part of its sessions",
    );
    assertEqual(
      (await imported.listSessions()).map((info) => info.id),
      [sessionIds[other.id]],
      "the sessions after the import was refused",
    );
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
    imported,
    agent,
    script,
  }) {
    script([fauxAssistantMessage("Hello there.")]);
    const { id } = await instance.createSession();
    await turn(instance.session(id), "Hi", "m1");
    const snapshot = await instance.export();
    const root = snapshot.sessions[0]!;
    const other = "conformance-extractor";
    const twin = { ...root, id: "twin", requestId: "s1" };
    const child = { ...root, id: "child", parent: { sessionId: root.id, toolCallId: "c" } };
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
          sessions: [root, { ...child, agent: other }],
        },
      ],
      ["two sessions created with one requestId", { ...snapshot, sessions: [{ ...root, requestId: "s1" }, twin] }],
      [
        "a session that admitted one requestId twice",
        { ...snapshot, sessions: [{ ...root, submissions: [...root.submissions, ...root.submissions] }] },
      ],
      ["a snapshot of an instance of another agent", { ...snapshot, scope: { kind: other, name: "a" } }],
      // A `createSession` retried with it would get the child session, which no `listSessions` shows.
      [
        "a child session created with a requestId",
        { ...snapshot, sessions: [root, { ...child, agent: "conformance-researcher", requestId: "public" }] },
      ],
      // No call sets a child session's tools: it runs all of its sub-agent's.
      [
        "a child session that selects tools",
        {
          ...snapshot,
          sessions: [
            root,
            { ...child, agent: "conformance-researcher", settings: { ...root.settings, tools: ["lookup"] } },
          ],
        },
      ],
      ["a title rename would refuse", { ...snapshot, sessions: [{ ...root, title: "x".repeat(101) }] }],
      // A runtime reads what a reply used as it shows the reply, so one without it could not be read.
      [
        "a reply without what it used",
        {
          ...snapshot,
          sessions: [
            {
              ...root,
              history: root.history.map((entry) =>
                entry.type === "assistant" ? { ...entry, message: { ...entry.message, usage: null } } : entry,
              ),
            },
          ],
        },
      ],
    ] as const) {
      await assertRejects(() => imported.import(value as never), InvalidRequestError, `an import of ${what}`);
    }
    assertEqual(await imported.listSessions(), [], "the sessions of the imports it refused");
    await imported.createSession();
    await assertRejects(
      () => imported.import(snapshot),
      InvalidRequestError,
      "an import into an instance with a session",
    );
  },
};
