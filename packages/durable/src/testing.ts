import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import * as z from "zod";

import { defineAgent, defineTool, modelCallId, scopeKey } from "@chia1104/motoko-core";
import type { MotokoInstance } from "@chia1104/motoko-core";
import type { ConformanceRunner, RecoveringRuntime, RuntimeConformanceSetup } from "@chia1104/motoko-core/testing";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoSessionView, MotokoEvent } from "@chia1104/motoko-wire";

import { memoryDriver } from "./driver.ts";
import type { Advance, SessionRef } from "./driver.ts";
import type { LoggedEntry } from "./log.ts";
import { createDurableRuntime } from "./runtime.ts";
import { memorySessionStore } from "./store.ts";
import type { SessionDoc, SessionStore } from "./store.ts";

/**
 * Calls `use` once with the app's driver, made to call `advance` for a session: what the runtime calls as its `start`.
 * Then it stops the driver.
 */
export type DriverProvider = (
  advance: Advance,
  use: (start: (ref: SessionRef) => void | Promise<void>) => Promise<void>,
) => Promise<void>;

const TIMEOUT_MS = 10_000;

class InjectedFault extends Error {
  override readonly name = "InjectedFault";
}

type Fault = "none" | "failBeforeCommit" | "failAfterCommit" | "startTwice";

function faulty(store: SessionStore, fault: Fault): SessionStore {
  const failed = new Set<string>();
  const once = (key: string) => !failed.has(key) && failed.add(key) !== undefined;
  return {
    ...store,
    async commit(scope, id, change) {
      const key = `${id} ${change.version}`;
      if (fault === "failBeforeCommit" && once(key)) throw new InjectedFault(`before commit ${key}`);
      const committed = await store.commit(scope, id, change);
      if (fault === "failAfterCommit" && committed && once(key)) throw new InjectedFault(`after commit ${key}`);
      return committed;
    },
  };
}

async function retrying<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof InjectedFault) || attempt >= 5) throw error;
    }
  }
}

async function foldUntil(instance: MotokoInstance, id: string, until: (event: MotokoEvent) => boolean) {
  const events: MotokoEvent[] = [];
  for await (const { event } of instance.session(id).events({ signal: AbortSignal.timeout(TIMEOUT_MS) })) {
    events.push(event);
    if (until(event)) return foldEvents(events);
  }
  throw new Error(`The session never got there; it read ${JSON.stringify(events.map((event) => event.type))}`);
}

function canonical(value: unknown, skip: readonly string[] = []): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (skip.includes(key)) return undefined;
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => a.localeCompare(b)));
  });
}

// A step sent again resends its request, which the provider reads more of from its cache, so a faulted run's replies
// report other usage than a clean run's.
const viewKey = (view: unknown) => canonical(view, ["at", "usage"]);

function failOnceThenAnswerByLastMessage(): FauxResponseFactory {
  let failed = false;
  return (context) => {
    if (!failed) {
      failed = true;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
    }
    const last = context.messages.at(-1);
    if (last?.role === "user") {
      return fauxAssistantMessage(fauxToolCall("note", { key: "a" }, { id: "note-1" }), { stopReason: "toolUse" });
    }
    if (last?.role === "toolResult" && last.toolCallId === "note-1") {
      return fauxAssistantMessage(fauxToolCall("erase", { key: "a" }, { id: "erase-1" }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("Erased a.");
  };
}

const agent = defineAgent({
  kind: "driver-conformance",
  instructions: "You keep notes.",
  tools: [
    defineTool({
      name: "note",
      description: "Read a note",
      tier: "read",
      replay: "safe",
      parameters: z.object({ key: z.string() }),
      execute: async ({ key }) => ({ text: `note ${key}: apples` }),
    }),
    defineTool({
      name: "erase",
      description: "Erase a note",
      tier: "write",
      replay: "safe",
      parameters: z.object({ key: z.string() }),
      execute: async ({ key }) => ({ text: `erased ${key}` }),
    }),
  ],
  policy: { requiresApproval: ["write"] },
});

async function scenario(withDriver: DriverProvider, fault: Fault): Promise<MotokoSessionView> {
  const faux = fauxProvider();
  const respond = failOnceThenAnswerByLastMessage();
  faux.setResponses(Array.from({ length: 20 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  let start: ((ref: SessionRef) => void | Promise<void>) | undefined;
  const runtime = createDurableRuntime({
    agents: [agent],
    store: faulty(memorySessionStore(), fault),
    models,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    ports: {},
    retry: { baseDelayMs: 20 },
    start: (ref) => {
      if (start === undefined) throw new Error("The driver is not running");
      return start(ref);
    },
  });
  let view: MotokoSessionView | undefined;
  try {
    await withDriver(
      (ref) => runtime.advance(ref),
      async (appStart) => {
        start =
          fault === "startTwice" ? async (ref) => void (await Promise.all([appStart(ref), appStart(ref)])) : appStart;
        const instance = runtime.get(agent, crypto.randomUUID());
        const { id } = await instance.createSession({ requestId: "s1" });
        const session = instance.session(id);
        await retrying(() => session.submit({ text: "Erase a", requestId: "m1" }));
        const { pendingApprovals } = await foldUntil(instance, id, (event) => event.type === "approval:request");
        await retrying(() => session.approve(pendingApprovals.map((toolCallId) => ({ toolCallId, approved: true }))));
        view = await foldUntil(instance, id, (event) => event.type === "run:end");
      },
    );
  } finally {
    await runtime.close();
  }
  if (view === undefined) throw new Error("The driver provider never called `use`");
  return view;
}

async function sameAsClean(withDriver: DriverProvider, fault: Fault) {
  const clean = viewKey(await scenario(withDriver, "none"));
  const faulted = viewKey(await scenario(withDriver, fault));
  if (faulted !== clean) throw new Error(`The run folded to ${faulted}, where a clean run folds to ${clean}`);
}

const cases: Record<string, (withDriver: DriverProvider) => Promise<void>> = {
  async "runs a session to its answer through a sleep, a tool call and a parked approval"(withDriver) {
    const view = await scenario(withDriver, "none");
    const items = view.items.map((item) =>
      item.kind === "tool"
        ? {
            kind: item.kind,
            callId: modelCallId(item.toolCallId),
            status: item.status,
            approved: item.approval?.approved,
          }
        : { kind: item.kind, text: "text" in item ? item.text : undefined },
    );
    const expected = [
      { kind: "user", text: "Erase a" },
      { kind: "assistant", text: "" },
      { kind: "tool", callId: "note-1", status: "ok" },
      { kind: "assistant", text: "" },
      { kind: "tool", callId: "erase-1", status: "ok", approved: true },
      { kind: "assistant", text: "Erased a." },
    ];
    if (viewKey(items) !== viewKey(expected) || view.status !== "idle") {
      throw new Error(`The session folded to ${viewKey(view)}`);
    }
  },
  "converges to a clean run when each commit throws once before it lands": (withDriver) =>
    sameAsClean(withDriver, "failBeforeCommit"),
  "converges to a clean run when each commit throws once after it lands": (withDriver) =>
    sameAsClean(withDriver, "failAfterCommit"),
  "converges to a clean run when each start runs twice at once": (withDriver) => sameAsClean(withDriver, "startTwice"),
  async "steps a sleeping session again soon after a start"(withDriver) {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" })]);
    const models = createModels();
    models.setProvider(faux.provider);
    let start: ((ref: SessionRef) => void | Promise<void>) | undefined;
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
      retry: { baseDelayMs: 60 * 60_000 },
      start: (ref) => {
        if (start === undefined) throw new Error("The driver is not running");
        return start(ref);
      },
    });
    try {
      await withDriver(
        (ref) => runtime.advance(ref),
        async (appStart) => {
          start = appStart;
          const instance = runtime.get(agent, crypto.randomUUID());
          const { id } = await instance.createSession();
          await instance.session(id).submit({ text: "Erase a", requestId: "m1" });
          await foldUntil(instance, id, (event) => event.type === "retry:wait");
          await instance.session(id).abort();
          const view = await foldUntil(instance, id, (event) => event.type === "run:end");
          if (view.status !== "idle" || view.items.at(-1)?.kind !== "notice") {
            throw new Error(`The aborted session folded to ${viewKey(view)}`);
          }
        },
      );
    } finally {
      await runtime.close();
    }
  },
  async "keeps what a reply streamed before an abort, and what it spent, though the abort starts the driver again"(
    withDriver,
  ) {
    const faux = fauxProvider({ tokensPerSecond: 50, tokenSize: { min: 2, max: 2 } });
    const text = "Apples and pears. ".repeat(200);
    faux.setResponses([fauxAssistantMessage(text)]);
    const models = createModels();
    models.setProvider(faux.provider);
    let start: ((ref: SessionRef) => void | Promise<void>) | undefined;
    const runtime = createDurableRuntime({
      agents: [agent],
      store: memorySessionStore(),
      models,
      defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
      ports: {},
      start: (ref) => {
        if (start === undefined) throw new Error("The driver is not running");
        return start(ref);
      },
    });
    try {
      await withDriver(
        (ref) => runtime.advance(ref),
        async (appStart) => {
          start = appStart;
          const instance = runtime.get(agent, crypto.randomUUID());
          const { id } = await instance.createSession();
          await instance.session(id).submit({ text: "List them", requestId: "m1" });
          await foldUntil(instance, id, (event) => event.type === "assistant:delta");
          await instance.session(id).abort();
          const view = await foldUntil(instance, id, (event) => event.type === "run:end");
          const kept = view.items.flatMap((item) => (item.kind === "assistant" ? [item.text] : [])).join("");
          if (kept === "" || !text.startsWith(kept)) {
            throw new Error(`The aborted session folded to ${viewKey(view)}`);
          }
          const { total } = await instance.session(id).usage();
          if (total.output === 0) throw new Error("The stopped request's usage was not recorded");
        },
      );
    } finally {
      await runtime.close();
    }
  },
};

/**
 * Registers the cases an app's driver must pass under `name`. The driver keeps three promises: once `start` ran for a
 * session, something calls `advance` for it soon, also while a sleep goes on, until it returns `park` or `done`; a throw
 * of `advance` is followed by another call; and `sleep` is followed by another call after its `ms`. Each case runs one session on the durable
 * runtime and pi-ai's faux provider, with its commits failing on purpose or its starts doubled, and checks that it
 * folds to the view of a clean run.
 */
export function registerDriverConformance(runner: ConformanceRunner, name: string, withDriver: DriverProvider): void {
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(cases)) runner.it(title, () => run(withDriver));
  });
}

/** Calls `use` once with the store under test, then cleans up whatever it holds. */
export type SessionStoreProvider = (use: (store: SessionStore) => Promise<void>) => Promise<void>;

function expectJson(actual: unknown, expected: unknown, what: string): void {
  // JSON.stringify returns undefined for undefined, which its type does not say.
  const [got, want] = [String(canonical(actual)), String(canonical(expected))];
  if (got !== want) throw new Error(`${what}: expected ${want.slice(0, 2_000)}, got ${got.slice(0, 2_000)}`);
}

const freshScope = (kind: string) => ({ kind: `session-store-${kind}`, name: crypto.randomUUID() });

const docWith = (fields: Partial<SessionDoc> = {}): SessionDoc => ({
  createdAt: 1_000,
  updatedAt: 1_000,
  model: { provider: "faux", modelId: "faux-1" },
  providerSessionId: "provider-1",
  head: 0,
  active: false,
  queue: [],
  submissions: {},
  ...fields,
});

const userEntry = (seq: number, text: string): LoggedEntry => ({
  seq,
  entry: { type: "user", text, at: 2_000 + seq, submissionId: `submission-${seq}` },
});

/** Strings a store must keep as they are: escapes `jsonb` rejects, a lone surrogate, astral and combining text. */
const AWKWARD = 'nul \u0000, lone \ud800 and \udfff, 🦊, e\u0301, \u2028, \\, "';

const sessionStoreCases: Record<string, (store: SessionStore) => Promise<void>> = {
  async "creates a session at version 1 with an empty log, and reads it back"(store) {
    const scope = freshScope("create");
    const doc = docWith({ title: "First" });
    const created = await store.create(scope, { id: "s-1", doc });
    expectJson(created, { id: "s-1", version: 1, doc }, "create");
    expectJson(await store.read(scope, "s-1"), created, "read");
    expectJson(await store.list(scope), [created], "list");
    expectJson(await store.entries(scope, "s-1", 0), [], "entries");
    expectJson(await store.read(scope, "s-2"), undefined, "read of another id");
  },

  async "returns the session a requestId created, as it is now, and only within its scope, with its requestId"(store) {
    const scope = freshScope("request");
    const first = await store.create(scope, { id: "s-1", doc: docWith(), requestId: "r-1" });
    expectJson(first.requestId, "r-1", "the requestId a create returns");
    const changed = docWith({ title: "Renamed", head: 1 });
    if (!(await store.commit(scope, "s-1", { version: first.version, doc: changed, entries: [userEntry(1, "hi")] }))) {
      throw new Error("The first commit was refused");
    }
    const again = await store.create(scope, { id: "s-2", doc: docWith({ title: "Other" }), requestId: "r-1" });
    const now = await store.read(scope, "s-1");
    expectJson(again, now, "a create retried with its requestId");
    expectJson(again.doc, changed, "the retried create's document");
    expectJson(now?.requestId, "r-1", "the requestId a read returns");
    expectJson(
      (await store.list(scope)).map(({ id, requestId }) => [id, requestId]),
      [["s-1", "r-1"]],
      "the sessions after the retry",
    );
    const other = freshScope("request");
    const elsewhere = await store.create(other, { id: "s-3", doc: docWith(), requestId: "r-1" });
    expectJson(elsewhere.id, "s-3", "the same requestId in another scope");
    const unnamed = await store.create(scope, { id: "s-4", doc: docWith() });
    expectJson(unnamed.id, "s-4", "a create without a requestId");
    expectJson((await store.read(scope, "s-4"))?.requestId, undefined, "the requestId of a session created without");
  },

  async "creates one session when two creates with one requestId race"(store) {
    const scope = freshScope("race");
    const created = await Promise.all(
      ["s-1", "s-2", "s-3"].map((id) => store.create(scope, { id, doc: docWith(), requestId: "r-1" })),
    );
    const ids = new Set(created.map(({ id }) => id));
    if (ids.size !== 1) throw new Error(`Racing creates made the sessions ${[...ids].join(", ")}`);
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      [...ids],
      "the sessions after the race",
    );
  },

  async "makes the sessions of an import, each with its log, in a scope that holds none"(store) {
    const scope = freshScope("imported");
    const first = { id: "s-1", doc: docWith({ title: AWKWARD, head: 2 }), requestId: AWKWARD };
    const second = { id: "s-2", doc: docWith({ head: 1 }) };
    const logs = { "s-1": [userEntry(1, "hi"), userEntry(2, AWKWARD)], "s-2": [userEntry(1, "hello")] };
    const imported = await store.import(scope, [
      { ...first, entries: logs["s-1"] },
      { ...second, entries: logs["s-2"] },
    ]);
    expectJson(imported, true, "an import into a scope that holds no session");
    expectJson(
      await store.list(scope),
      [
        { ...first, version: 1 },
        { ...second, version: 1 },
      ],
      "the sessions the import made",
    );
    for (const [id, log] of Object.entries(logs))
      expectJson(await store.entries(scope, id, 0), log, `the log of ${id}`);
    expectJson(
      (await store.create(scope, { id: "s-3", doc: docWith(), requestId: AWKWARD })).id,
      "s-1",
      "a create with the requestId of an imported session",
    );
    const doc = docWith({ head: 3 });
    expectJson(
      await store.commit(scope, "s-1", { version: 1, doc, entries: [userEntry(3, "again")] }),
      true,
      "a commit to an imported session",
    );
    expectJson(await store.entries(scope, "s-1", 2), [userEntry(3, "again")], "the log after the commit");
  },

  async "makes an import of many sessions with long logs in one write"(store) {
    const scope = freshScope("import-large");
    // More entries than a statement that grows a level for each can take: MySQL 8.0.28 fails a union of 16,000 selects.
    const sessions = Array.from({ length: 40 }, (_session, at) => ({
      id: `s-${at}`,
      doc: docWith({ head: 500 }),
      entries: Array.from({ length: 500 }, (_entry, index) => userEntry(index + 1, `${at}: ${"apples ".repeat(40)}`)),
    }));
    expectJson(await store.import(scope, sessions), true, "an import of 40 sessions of 500 entries each");
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      sessions.map(({ id }) => id),
      "the sessions it made, in their order",
    );
    expectJson(await store.entries(scope, "s-39", 498), sessions[39]!.entries.slice(498), "the end of the last log");
  },

  async "writes nothing of an import into a scope that holds a session, and lets one of imports that race write"(
    store,
  ) {
    const scope = freshScope("import-refused");
    const known = await store.create(scope, { id: "s-1", doc: docWith() });
    const fresh = { id: "s-new", doc: docWith({ head: 1 }), entries: [userEntry(1, "hi")] };
    for (const [what, sessions] of [
      ["an import beside the scope's session", [fresh]],
      // Its log goes to no session the import did not make.
      ["an import of the session's id", [{ id: "s-1", doc: docWith({ head: 1 }), entries: [userEntry(1, "hi")] }]],
    ] as const) {
      expectJson(await store.import(scope, sessions), false, what);
    }
    expectJson(await store.list(scope), [known], "the sessions after the imports it refused");
    expectJson(await store.entries(scope, "s-new", 0), [], "the log of a session of an import it refused");
    expectJson(await store.entries(scope, "s-1", 0), [], "the log of the scope's session");
    await store.delete(scope, "s-1");
    expectJson(await store.import(scope, [fresh]), true, "an import once the scope's session was deleted");

    // Imports of sessions none of which shares an id or a requestId with another's, as two snapshots' are, in rounds
    // that give a store's locks a chance to meet.
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    for (let round = 0; round < 10; round += 1) {
      const racing = freshScope("import-race");
      const results = await Promise.all(
        names.map((name) =>
          store.import(racing, [
            { id: `first-${name}`, doc: docWith({ title: name }), entries: [] },
            { id: `second-${name}`, doc: docWith({ title: name, head: 1 }), entries: [userEntry(1, name)] },
          ]),
        ),
      );
      const winners = names.filter((_name, index) => results[index]);
      if (winners.length !== 1) throw new Error(`Racing imports wrote ${winners.length} times`);
      const winner = winners[0]!;
      expectJson(
        (await store.list(racing)).map(({ id, doc }) => [id, doc.title]),
        [
          [`first-${winner}`, winner],
          [`second-${winner}`, winner],
        ],
        "the sessions after imports that raced",
      );
      expectJson(await store.entries(racing, `second-${winner}`, 0), [userEntry(1, winner)], "the winner's log");
    }
  },

  async "tells requestIds apart by every code unit"(store) {
    const scope = freshScope("request-units");
    const ids = ["\ud800", "\ufffd", "a\u0000b", "a"];
    for (const [index, requestId] of ids.entries()) {
      const created = await store.create(scope, { id: `s-${index}`, doc: docWith(), requestId });
      expectJson(created.id, `s-${index}`, `the create with requestId ${JSON.stringify(requestId)}`);
    }
    for (const [index, requestId] of ids.entries()) {
      const again = await store.create(scope, { id: "s-new", doc: docWith(), requestId });
      expectJson(again.id, `s-${index}`, `the retried create with requestId ${JSON.stringify(requestId)}`);
    }
    expectJson(
      (await store.list(scope)).map(({ requestId }) => requestId),
      ids,
      "the requestIds the sessions were created with",
    );
  },

  async "keeps the sessions of a scope whose kind and name are as long as a scope allows"(store) {
    // Random ideographs do not compress: about 6 KB of scope, past what an index entry holds on some databases.
    const ideographs = () =>
      String.fromCodePoint(...crypto.getRandomValues(new Uint16Array(1_024)).map((value) => 0x4e00 + (value % 0x5000)));
    const scope = { kind: ideographs(), name: ideographs() };
    const other = { kind: scope.kind, name: `${scope.name.slice(0, -1)}.` };
    const created = await store.create(scope, { id: "s-1", doc: docWith(), requestId: "r-1" });
    expectJson(await store.create(scope, { id: "s-2", doc: docWith(), requestId: "r-1" }), created, "a retried create");
    const committed = await store.commit(scope, "s-1", {
      version: created.version,
      doc: docWith({ head: 1 }),
      entries: [userEntry(1, "hi")],
    });
    if (!committed) throw new Error("The commit was refused");
    expectJson(await store.entries(scope, "s-1", 0), [userEntry(1, "hi")], "the log");
    expectJson(
      (await store.create(other, { id: "s-1", doc: docWith(), requestId: "r-1" })).version,
      1,
      "another scope",
    );
    expectJson(
      (await store.list(scope)).map(({ id, version }) => [id, version]),
      [["s-1", 2]],
      "the scope's sessions",
    );
  },

  async "lists a scope's sessions oldest first and keeps scopes apart"(store) {
    const scope = freshScope("list");
    const other = freshScope("list");
    for (const id of ["c", "a", "b"]) await store.create(scope, { id, doc: docWith({ title: `here ${id}` }) });
    await store.create(other, { id: "a", doc: docWith({ title: "there a" }) });
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      ["c", "a", "b"],
      "the scope's sessions",
    );
    expectJson(
      (await store.list(other)).map(({ id }) => id),
      ["a"],
      "the other scope's sessions",
    );
    const here = await store.read(scope, "a");
    if (here === undefined) throw new Error("The scope's session a is gone");
    const committed = await store.commit(scope, "a", {
      version: here.version,
      doc: docWith({ title: "here a, changed", head: 1 }),
      entries: [userEntry(1, "here")],
    });
    if (!committed) throw new Error("The commit was refused");
    expectJson((await store.read(other, "a"))?.doc.title, "there a", "the other scope's session a");
    expectJson(await store.entries(other, "a", 0), [], "the other scope's log");
    await store.delete(other, "a");
    expectJson((await store.read(scope, "a"))?.doc.title, "here a, changed", "the scope's session a");
    expectJson(await store.list(freshScope("list")), [], "a scope with no session");
  },

  async "commits a document with its entries at the version it read, and refuses a stale version"(store) {
    const scope = freshScope("commit");
    const created = await store.create(scope, { id: "s-1", doc: docWith() });
    const firstDoc = docWith({ head: 2, active: true, run: 1 });
    const first = [userEntry(1, "one"), userEntry(2, "two")];
    if (!(await store.commit(scope, "s-1", { version: created.version, doc: firstDoc, entries: first }))) {
      throw new Error("The commit at the created version was refused");
    }
    const after = await store.read(scope, "s-1");
    if (after === undefined || after.version === created.version) {
      throw new Error(`The commit left the version at ${after?.version}`);
    }
    expectJson(after.doc, firstDoc, "the committed document");
    expectJson(await store.entries(scope, "s-1", 0), first, "the log");
    expectJson(await store.entries(scope, "s-1", 1), first.slice(1), "the log after seq 1");
    expectJson(await store.entries(scope, "s-1", 2), [], "the log after its head");
    const stale = await store.commit(scope, "s-1", {
      version: created.version,
      doc: docWith({ title: "stale", head: 3 }),
      entries: [userEntry(3, "stale")],
    });
    if (stale) throw new Error("A commit at a stale version landed");
    expectJson(await store.read(scope, "s-1"), after, "the session after the stale commit");
    expectJson(await store.entries(scope, "s-1", 0), first, "the log after the stale commit");
    const secondDoc = docWith({ head: 3, active: false });
    if (
      !(await store.commit(scope, "s-1", { version: after.version, doc: secondDoc, entries: [userEntry(3, "three")] }))
    ) {
      throw new Error("The commit at the new version was refused");
    }
    expectJson(await store.entries(scope, "s-1", 2), [userEntry(3, "three")], "the log after seq 2");
    const third = await store.read(scope, "s-1");
    if (third === undefined || third.version === after.version || third.version === created.version) {
      throw new Error(`The versions ${created.version}, ${after.version} and ${third?.version} repeat`);
    }
    if (!(await store.commit(scope, "s-1", { version: third.version, doc: secondDoc, entries: [] }))) {
      throw new Error("A commit without entries was refused");
    }
  },

  async "lands exactly one of the commits that race at one version"(store) {
    const scope = freshScope("commit-race");
    const created = await store.create(scope, { id: "s-1", doc: docWith() });
    const writers = ["w-1", "w-2", "w-3", "w-4", "w-5"];
    const landed = await Promise.all(
      writers.map((writer) =>
        store.commit(scope, "s-1", {
          version: created.version,
          doc: docWith({ title: writer, head: 2 }),
          entries: [userEntry(1, writer), userEntry(2, writer)],
        }),
      ),
    );
    const winners = writers.filter((_, index) => landed[index]);
    const [winner] = winners;
    if (winners.length !== 1 || winner === undefined) {
      throw new Error(`The writers ${winners.join(", ") || "none"} landed`);
    }
    expectJson((await store.read(scope, "s-1"))?.doc.title, winner, "the document");
    expectJson(await store.entries(scope, "s-1", 0), [userEntry(1, winner), userEntry(2, winner)], "the log");
  },

  async "makes a commit's child sessions, in order, as the commit lands, and none for a commit it refuses"(store) {
    const scope = freshScope("commit-child");
    const created = await store.create(scope, { id: "s-1", doc: docWith() });
    await store.create(scope, { id: "s-2", doc: docWith() });
    const children = [
      { id: "c-2", doc: docWith({ title: AWKWARD, agent: "helper" }) },
      { id: "c-1", doc: docWith({ title: "Second", agent: "helper" }) },
      { id: "c-3", doc: docWith() },
    ];
    const stale = await store.commit(scope, "s-1", {
      version: created.version + 1,
      doc: docWith({ head: 1 }),
      entries: [userEntry(1, "stale")],
      children,
    });
    if (stale) throw new Error("A commit at a version the session is not at landed");
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      ["s-1", "s-2"],
      "the sessions after the refused commit",
    );
    const gone = await store.commit(scope, "never", { version: 1, doc: docWith(), entries: [], children });
    if (gone) throw new Error("A commit to a session the scope lacks landed");
    expectJson(await store.read(scope, "c-1"), undefined, "the child of a commit to a session the scope lacks");
    const landed = await store.commit(scope, "s-1", {
      version: created.version,
      doc: docWith({ head: 1 }),
      entries: [userEntry(1, "one")],
      children,
    });
    if (!landed) throw new Error("The commit at the created version was refused");
    for (const child of children) {
      expectJson(await store.read(scope, child.id), { ...child, version: 1 }, "a child the commit made");
    }
    expectJson(await store.entries(scope, "c-1", 0), [], "the child's log");
    expectJson(await store.entries(scope, "s-1", 0), [userEntry(1, "one")], "the log of the session committed to");
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      ["s-1", "s-2", "c-2", "c-1", "c-3"],
      "the sessions, the children after the others in the order of the commit",
    );
    const committed = await store.commit(scope, "c-1", {
      version: 1,
      doc: docWith({ head: 1 }),
      entries: [userEntry(1, "task")],
    });
    if (!committed) throw new Error("A commit to the child was refused");
    expectJson(await store.entries(scope, "c-1", 0), [userEntry(1, "task")], "the child's log after a commit");
    expectJson(await store.list(freshScope("commit-child")), [], "another scope");
  },

  async "makes the children of the one commit that lands, of commits that race at one version"(store) {
    const scope = freshScope("commit-child-race");
    const created = await store.create(scope, { id: "s-1", doc: docWith() });
    const writers = ["w-1", "w-2", "w-3", "w-4", "w-5"];
    const landed = await Promise.all(
      writers.map((writer) =>
        store.commit(scope, "s-1", {
          version: created.version,
          doc: docWith({ title: writer, head: 1 }),
          entries: [userEntry(1, writer)],
          children: ["1", "2"].map((at) => ({ id: `child ${at} of ${writer}`, doc: docWith({ title: writer }) })),
        }),
      ),
    );
    const winners = writers.filter((_, index) => landed[index]);
    if (winners.length !== 1) throw new Error(`The writers ${winners.join(", ") || "none"} landed`);
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      ["s-1", `child 1 of ${winners[0]}`, `child 2 of ${winners[0]}`],
      "the sessions after the race",
    );
  },

  async "deletes a session with its log and refuses a commit to it"(store) {
    const scope = freshScope("delete");
    const gone = await store.create(scope, { id: "gone", doc: docWith(), requestId: "r-gone" });
    const kept = await store.create(scope, { id: "kept", doc: docWith() });
    for (const { id, version } of [gone, kept]) {
      await store.commit(scope, id, { version, doc: docWith({ head: 1 }), entries: [userEntry(1, id)] });
    }
    await store.delete(scope, "gone");
    expectJson(await store.read(scope, "gone"), undefined, "the deleted session");
    expectJson(await store.entries(scope, "gone", 0), [], "the deleted session's log");
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      ["kept"],
      "the sessions left",
    );
    expectJson(await store.entries(scope, "kept", 0), [userEntry(1, "kept")], "the kept session's log");
    const refused = await store.commit(scope, "gone", { version: 2, doc: docWith(), entries: [userEntry(2, "late")] });
    if (refused) throw new Error("A commit to a deleted session landed");
    await store.delete(scope, "gone");
    await store.delete(scope, "never");
    expectJson(await store.read(scope, "gone"), undefined, "the session deleted twice");
    const again = await store.create(scope, { id: "again", doc: docWith(), requestId: "r-gone" });
    expectJson(again.id, "again", "a create with the deleted session's requestId");
  },

  async "finds no session under an id it never created, whatever its code units"(store) {
    const scope = freshScope("odd-ids");
    await store.create(scope, { id: "\ufffd", doc: docWith() });
    for (const id of ["\ud800", "a\u0000b", "", "x".repeat(10_000)]) {
      expectJson(await store.read(scope, id), undefined, `read of ${JSON.stringify(id.slice(0, 8))}`);
      expectJson(await store.entries(scope, id, 0), [], `entries of ${JSON.stringify(id.slice(0, 8))}`);
      const committed = await store.commit(scope, id, { version: 1, doc: docWith(), entries: [] });
      if (committed) throw new Error(`A commit to ${JSON.stringify(id.slice(0, 8))} landed`);
      await store.delete(scope, id);
    }
    expectJson(
      (await store.list(scope)).map(({ id }) => id),
      ["\ufffd"],
      "the sessions",
    );
  },

  async "keeps documents and entries as the JSON they were, large ones too"(store) {
    const scope = freshScope("json");
    const large = "é".repeat(100_000);
    const doc = docWith({
      title: AWKWARD,
      firstMessage: large,
      metadata: { awkward: AWKWARD, nested: [1, 1.5, -3, 1e21, true, false, null, { [AWKWARD]: [] }] },
      queue: [{ submissionId: "q-1", text: AWKWARD, whenBusy: "steer", at: 3_000, metadata: { n: 0 } }],
      submissions: { [AWKWARD]: { submissionId: "q-1", title: AWKWARD } },
      retry: { attempt: 2, at: 4_000, error: AWKWARD },
    });
    const created = await store.create(scope, { id: "s-1", doc, requestId: AWKWARD });
    expectJson(created.doc, doc, "the created document");
    const entries: LoggedEntry[] = [
      userEntry(1, AWKWARD),
      {
        seq: 2,
        entry: {
          type: "result",
          toolCallId: AWKWARD,
          toolName: "note",
          status: "ok",
          content: [{ type: "text", text: large }],
          details: { awkward: AWKWARD, list: [0, -1.25, null] },
          at: 5_000,
        },
      },
    ];
    if (!(await store.commit(scope, "s-1", { version: created.version, doc, entries }))) {
      throw new Error("The commit was refused");
    }
    expectJson((await store.read(scope, "s-1"))?.doc, doc, "the read document");
    expectJson((await store.list(scope))[0]?.doc, doc, "the listed document");
    expectJson((await store.read(scope, "s-1"))?.requestId, AWKWARD, "the read requestId");
    expectJson(await store.entries(scope, "s-1", 0), entries, "the log");
    expectJson((await store.create(scope, { id: "s-2", doc: docWith(), requestId: AWKWARD })).id, "s-1", "the retry");
  },
};

/**
 * Registers the guarantees of a `SessionStore` under `name`: a create is idempotent by its requestId within a scope,
 * also when two race, and every read returns the requestId; an import writes its sessions with their logs together,
 * or nothing when the scope holds a session, and of imports that race exactly one writes; a commit lands only at the
 * version it read, with the children it makes, and of commits racing at one version exactly one lands; scopes are kept
 * apart; a delete takes the log with it; and documents and entries come back as the JSON they were, whatever their
 * strings hold.
 */
export function registerSessionStoreConformance(
  runner: ConformanceRunner,
  name: string,
  provider: SessionStoreProvider,
): void {
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(sessionStoreCases)) runner.it(title, () => provider(run));
  });
}

const crashed = () => Promise.reject(new Error("The process crashed"));

/**
 * Makes durable runtimes on `store` for core's `registerRecoveryConformance`, each as one process of an app. A process
 * reaches `store` through a connection that `crash` cuts, so nothing it still runs reaches the data, and drives its
 * sessions on a `memoryDriver`. `recover` starts again every session a process of the app was given to drive, as the
 * app's durable engine, which outlives a process, does.
 */
export function crashableDurable(store: SessionStore): (setup: RuntimeConformanceSetup) => RecoveringRuntime {
  // The sessions the app's durable engine was given to drive, which it keeps across a crash, as a job queue does.
  const driven = new Map<string, SessionRef>();
  return (setup) => {
    let alive = true;
    const connection: SessionStore = {
      create: (scope, session) => (alive ? store.create(scope, session) : crashed()),
      import: (scope, sessions) => (alive ? store.import(scope, sessions) : crashed()),
      list: (scope) => (alive ? store.list(scope) : crashed()),
      read: (scope, id) => (alive ? store.read(scope, id) : crashed()),
      entries: (scope, id, after) => (alive ? store.entries(scope, id, after) : crashed()),
      commit: (scope, id, change) => (alive ? store.commit(scope, id, change) : crashed()),
      delete: (scope, id) => (alive ? store.delete(scope, id) : crashed()),
    };
    const driver = memoryDriver((ref) => runtime.advance(ref));
    const runtime = createDurableRuntime({
      ...setup,
      store: connection,
      ports: {},
      start(ref) {
        driven.set(JSON.stringify([scopeKey(ref.scope), ref.sessionId]), ref);
        driver.start(ref);
      },
    });
    return {
      runtime: {
        get: (agent, name) => runtime.get(agent, name),
        async close() {
          await runtime.close();
          await driver.close();
        },
      },
      async crash() {
        alive = false;
      },
      async recover() {
        for (const ref of driven.values()) driver.start(ref);
      },
    };
  };
}
