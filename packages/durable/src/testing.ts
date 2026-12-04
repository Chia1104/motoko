import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { AgentInstance } from "@chia1104/motoko-core";
import type { ConformanceRunner } from "@chia1104/motoko-core/testing";
import { foldEvents } from "@chia1104/motoko-wire";
import type { AgentSessionView, AgentWireEvent } from "@chia1104/motoko-wire";

import type { Advance, SessionRef } from "./driver.ts";
import { createDurableRuntime } from "./runtime.ts";
import { memorySessionStore } from "./store.ts";
import type { SessionStore } from "./store.ts";

/**
 * Calls `use` once with the app's driver, made to call `advance` for a session: what the runtime calls as its `start`.
 * Then it stops the driver.
 */
export type DriverProvider = (
  advance: Advance,
  use: (start: (ref: SessionRef) => void | Promise<void>) => Promise<void>,
) => Promise<void>;

const TIMEOUT_MS = 10_000;

/** The failure the suite injects. A session call that meets it is called again, as a client retries one. */
class InjectedFault extends Error {
  override readonly name = "InjectedFault";
}

/** How a run goes wrong: each commit throws once before it lands or once after, or each start runs twice. */
type Fault = "none" | "before" | "after" | "twice";

function faulty(store: SessionStore, fault: Fault): SessionStore {
  const failed = new Set<string>();
  const once = (key: string) => !failed.has(key) && failed.add(key) !== undefined;
  return {
    create: (scope, session) => store.create(scope, session),
    list: (scope) => store.list(scope),
    read: (scope, id) => store.read(scope, id),
    entries: (scope, id, after) => store.entries(scope, id, after),
    delete: (scope, id) => store.delete(scope, id),
    async commit(scope, id, change) {
      const key = `${id} ${change.version}`;
      if (fault === "before" && once(key)) throw new InjectedFault(`before commit ${key}`);
      const committed = await store.commit(scope, id, change);
      if (fault === "after" && committed && once(key)) throw new InjectedFault(`after commit ${key}`);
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

/** The session's events from its start, folded until `until` holds for one. */
async function foldUntil(instance: AgentInstance, id: string, until: (event: AgentWireEvent) => boolean) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const events: AgentWireEvent[] = [];
  try {
    for await (const { event } of instance.session(id).events({ signal: controller.signal })) {
      events.push(event);
      if (until(event)) return foldEvents(events);
    }
  } finally {
    clearTimeout(timer);
  }
  throw new Error(`The session never got there; it read ${JSON.stringify(events.map((event) => event.type))}`);
}

/** A view as JSON with its keys sorted and its times left out, which differ between two runs. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (key === "at") return undefined;
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => a.localeCompare(b)));
  });
}

/**
 * The model of the suite's session, which answers from what it was sent, so a request sent twice by two workers gets
 * the same reply. Its first request fails for a passing reason, which the runtime sends again after a sleep.
 */
function responder(): FauxResponseFactory {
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

/** Runs the suite's session on the app's driver with `fault`, and resolves its view once its run ended. */
async function scenario(withDriver: DriverProvider, fault: Fault): Promise<AgentSessionView> {
  const faux = fauxProvider();
  const respond = responder();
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
  let view: AgentSessionView | undefined;
  try {
    await withDriver(
      (ref) => runtime.advance(ref),
      async (appStart) => {
        start = fault === "twice" ? async (ref) => void (await Promise.all([appStart(ref), appStart(ref)])) : appStart;
        const instance = runtime.get(agent, crypto.randomUUID());
        const { id } = await instance.createSession({ requestId: "s1" });
        const session = instance.session(id);
        await retrying(() => session.submit({ text: "Erase a", requestId: "m1" }));
        await foldUntil(instance, id, (event) => event.type === "approval:request");
        await retrying(() => session.approve([{ toolCallId: "erase-1", approved: true }]));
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
  const clean = canonical(await scenario(withDriver, "none"));
  const faulted = canonical(await scenario(withDriver, fault));
  if (faulted !== clean) throw new Error(`The run folded to ${faulted}, where a clean run folds to ${clean}`);
}

const cases: Record<string, (withDriver: DriverProvider) => Promise<void>> = {
  async "runs a session to its answer through a sleep, a tool call and a parked approval"(withDriver) {
    const view = await scenario(withDriver, "none");
    const items = view.items.map((item) =>
      item.kind === "tool"
        ? { kind: item.kind, toolCallId: item.toolCallId, status: item.status, approved: item.approval?.approved }
        : { kind: item.kind, text: "text" in item ? item.text : undefined },
    );
    const expected = [
      { kind: "user", text: "Erase a" },
      { kind: "assistant", text: "" },
      { kind: "tool", toolCallId: "note-1", status: "ok" },
      { kind: "assistant", text: "" },
      { kind: "tool", toolCallId: "erase-1", status: "ok", approved: true },
      { kind: "assistant", text: "Erased a." },
    ];
    if (canonical(items) !== canonical(expected) || view.status !== "idle") {
      throw new Error(`The session folded to ${canonical(view)}`);
    }
  },
  "converges to a clean run when each commit throws once before it lands": (withDriver) =>
    sameAsClean(withDriver, "before"),
  "converges to a clean run when each commit throws once after it lands": (withDriver) =>
    sameAsClean(withDriver, "after"),
  "converges to a clean run when each start runs twice at once": (withDriver) => sameAsClean(withDriver, "twice"),
};

/**
 * Registers the cases an app's driver must pass under `name`. The driver keeps three promises: once `start` ran for a
 * session, something calls `advance` for it until it returns `park` or `done`; a throw of `advance` is followed by
 * another call; and `sleep` is followed by another call after its `ms`. Each case runs one session on the durable
 * runtime and pi-ai's faux provider, with its commits failing on purpose or its starts doubled, and checks that it
 * folds to the view of a clean run.
 */
export function registerDriverConformance(runner: ConformanceRunner, name: string, withDriver: DriverProvider): void {
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(cases)) runner.it(title, () => run(withDriver));
  });
}
