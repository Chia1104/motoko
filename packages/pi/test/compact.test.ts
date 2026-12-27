import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";
import type { MotokoEvent, StreamItem } from "@chia1104/motoko-wire";

import type { InstanceReport, PiRuntimeOptions } from "../src/index.ts";

import {
  committedOnly,
  eventually,
  expectEveryResumeFolds,
  fauxModels,
  fold,
  follow,
  isRunEnd,
  memoryHost,
  openRuntime,
  readUntil,
} from "./helpers.ts";

const agent = defineAgent({ kind: "chat", instructions: "You chat.", tools: [] });

const settings: PiRuntimeOptions<unknown>["settings"] = {
  compaction: { keepRecentTokens: 1 },
  retry: { enabled: false },
};

function setup(more: Partial<Pick<PiRuntimeOptions<unknown>, "settings" | "onReport">> = {}) {
  const { faux, models, model } = fauxModels();
  const runtime = openRuntime({
    agents: [agent],
    host: memoryHost(),
    models,
    ports: {},
    defaultModel: model,
    settings,
    ...more,
  });
  return { faux, instance: runtime.get(agent, "c") };
}

async function chatted(more?: Parameters<typeof setup>[0]) {
  const { faux, instance } = setup(more);
  const session = instance.session((await instance.createSession()).id);
  faux.setResponses([fauxAssistantMessage("Hello."), fauxAssistantMessage("Apples are red.")]);
  await session.submit({ text: "Hi", requestId: "1" });
  await session.submit({ text: "What colour are apples?", requestId: "2" });
  await readUntil(session, (_event, items) => items.filter((item) => isRunEnd(item.event)).length === 2);
  return { faux, instance, session };
}

const types = (items: readonly StreamItem[]) => items.map((item) => item.event.type);
const isCompactionEnd = (event: MotokoEvent) => event.type === "compaction:end";

/** The pi docs' "Reports": what `onReport` hears of a model request that failed. */
describe("a request_failed report", () => {
  const refused = "401 Incorrect API key provided: sk-secret";
  const failed = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });

  async function reporting(retry = { enabled: true, maxRetries: 1, baseDelayMs: 1 }) {
    const reports: InstanceReport[] = [];
    const onReport = (report: InstanceReport) => void reports.push(report);
    const chat = await chatted({ settings: { ...settings, retry }, onReport });
    const run = async (requestId: string, responses: FauxResponseStep[]) => {
      chat.faux.setResponses(responses);
      return chat.session.wait((await chat.session.submit({ text: "And pears?", requestId })).submissionId);
    };
    return { ...chat, reports, run };
  }

  it("quotes the provider for each request of a reply that failed, and says which was the last", async () => {
    const { session, instance, reports, run } = await reporting();
    await run("3", [failed("503 Service Unavailable"), failed("503 Service Unavailable")]);
    await run("4", [failed(refused)]);
    const at = { source: "runtime", scope: instance.scope, kind: "request_failed", sessionId: session.id };
    const model = expect.objectContaining({ modelId: expect.any(String) });
    expect(reports).toEqual([
      { ...at, purpose: "reply", model, error: "503 Service Unavailable", attempt: 1, gaveUp: false },
      { ...at, purpose: "reply", model, error: "503 Service Unavailable", attempt: 2, gaveUp: true },
      { ...at, purpose: "reply", model, error: refused, attempt: 1, gaveUp: true },
    ]);
  });

  it("tells of an overflow whose run goes on with a compaction, and of a summary that is none", async () => {
    const { reports, run } = await reporting();
    const overflow = "prompt is too long: 213462 tokens > 200000 maximum";
    const outcome = await run("3", [failed(overflow), fauxAssistantMessage("Half a", { stopReason: "length" })]);
    expect(outcome).toMatchObject({ status: "unanswered", code: "model_error" });
    expect(reports).toMatchObject([
      { kind: "request_failed", purpose: "reply", error: overflow, attempt: 1, gaveUp: false },
      { kind: "request_failed", purpose: "compaction", attempt: 1, gaveUp: true },
    ]);
  });

  it("tells of each summary request that failed, once", async () => {
    const { faux, session, reports, run } = await reporting();
    faux.setResponses([failed("503 Service Unavailable"), failed(refused)]);
    await session.compact();
    await eventually(() => reports.length === 2);
    await run("3", [fauxAssistantMessage("Pears are green.")]);
    expect(reports).toMatchObject([
      { purpose: "compaction", error: "503 Service Unavailable", attempt: 1, gaveUp: false },
      { purpose: "compaction", error: `Summarization failed: ${refused}`, attempt: 2, gaveUp: true },
    ]);
  });
});

describe("compacting a session", () => {
  it("shows why a compaction failed, until one succeeds", async () => {
    const { faux, session } = await chatted();
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" })]);
    const reader = follow(session);
    await session.compact();
    const items = await reader.until((read) => read.some((item) => isCompactionEnd(item.event)));
    expect(items.find((item) => isCompactionEnd(item.event))?.event).toEqual({
      type: "compaction:end",
      error: "Summarization failed: overloaded",
    });
    expect(fold(items).compaction).toEqual({ status: "failed", error: "Summarization failed: overloaded" });
    expect(types(items)).not.toContain("session:compacted");
    const late = await readUntil(session, isCompactionEnd);
    expect(fold(late).compaction).toEqual(fold(items).compaction);

    faux.setResponses([fauxAssistantMessage("A summary.")]);
    await session.compact();
    await reader.until((read) => read.filter((item) => isCompactionEnd(item.event)).length === 2);
    await reader.stop();
    expect(fold(reader.items).compaction).toBeUndefined();
  });

  it("folds the same view for a client resuming from any cursor, during the compaction and after it", async () => {
    const { faux, session } = await chatted();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const held: FauxResponseStep = async () => {
      await released;
      return fauxAssistantMessage("A summary.");
    };
    faux.setResponses([held]);
    const reader = follow(session);
    await reader.until((items) => items.filter((item) => isRunEnd(item.event)).length === 2);
    const before = reader.items.at(-1)!.cursor;

    await session.compact();
    await reader.until((items) => items.some((item) => item.event.type === "compaction:start"));
    const during = fold(reader.items);
    expect(during.compaction).toEqual({ status: "running", reason: "manual" });
    const caughtUp = await readUntil(
      session,
      (_event, items) => items.some((item) => item.event.type === "compaction:start"),
      { from: committedOnly(before) },
    );
    expect(
      fold([...reader.items.slice(0, reader.items.findIndex((item) => item.cursor === before) + 1), ...caughtUp]),
    ).toEqual(during);

    release();
    await reader.until((items) => items.some((item) => isCompactionEnd(item.event)));
    const compaction = reader.items.slice(reader.items.findIndex((item) => item.event.type === "compaction:start"));
    expect(compaction.map((item) => item.event)).toEqual([
      { type: "compaction:start", reason: "manual" },
      { type: "session:compacted", messageId: expect.any(String), summary: "A summary.", at: expect.any(Number) },
      { type: "compaction:end" },
    ]);
    await expectEveryResumeFolds(session, reader.items);
    await reader.stop();
  });
});
