// Each test expects what the pi docs' "Durable approval" says.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as z from "zod";

import { ApprovalNotPendingError, defineAgent } from "@chia1104/motoko-core";
import type { ApprovedBy, ToolContext } from "@chia1104/motoko-core";
import type { MotokoEventOf, StreamItem } from "@chia1104/motoko-wire";

import { createPiRuntime } from "../src/index.ts";
import type { MotokoHost } from "../src/index.ts";
import { definePiTool } from "../src/tools.ts";

import {
  asked,
  durableMemoryHost,
  eventually,
  expectEveryResumeFolds,
  fauxModels,
  fold,
  follow,
  isAsked,
  isRunEnd,
  memoryPlace,
  openRuntime,
  readUntil,
  settledTypes,
  toolItem,
} from "./helpers.ts";

interface Ports {
  readonly deleted: string[];
  /** Who approved each call of `remove`, as it read it. */
  readonly approvedBy?: (ApprovedBy | undefined)[];
  readonly pause?: () => Promise<void>;
}

const remove = definePiTool({
  name: "remove",
  description: "Delete a note",
  tier: "write",
  callers: ["model", "tools"],
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports, approvedBy }: ToolContext<Ports>) {
    ports.deleted.push(key);
    ports.approvedBy?.push(approvedBy);
    return { text: `deleted ${key}` };
  },
});

const pause = definePiTool({
  name: "pause",
  description: "Wait for a moment",
  tier: "read",
  callers: ["model", "tools"],
  parameters: z.object({}),
  async execute(_args, { ports }: ToolContext<Ports>) {
    await ports.pause?.();
    return { text: "paused" };
  },
});

const notes = defineAgent<Ports>({
  kind: "notes",
  instructions: "You keep notes.",
  tools: [remove, pause],
  policy: { requiresApproval: ["write"] },
});

const sandbox = new CodemodeSandbox();
afterAll(async () => {
  await sandbox.close();
});

function start(
  host: MotokoHost,
  ports: Ports,
  {
    models = fauxModels(),
    closeIdleAfterMs,
    nestedApprovalTimeoutMs,
    extension = createCodemodeExtension({ sandbox, models: false }),
  }: {
    models?: ReturnType<typeof fauxModels>;
    closeIdleAfterMs?: number;
    nestedApprovalTimeoutMs?: number;
    extension?: Extension;
  } = {},
) {
  const runtime = openRuntime({
    agents: [notes],
    host,
    models: models.models,
    ports,
    defaultModel: models.model,
    extensionsFor: () => [{ extension, tier: () => "exec" }],
    ...(closeIdleAfterMs !== undefined && { closeIdleAfterMs }),
    ...(nestedApprovalTimeoutMs !== undefined && { nestedApprovalTimeoutMs }),
  });
  return { faux: models.faux, instance: runtime.get(notes, "alice"), runtime };
}

const deleteByScript = [
  fauxAssistantMessage(fauxToolCall("codemode", { code: 'text(await tools.remove({ key: "a" }));' }, { id: "cm-1" }), {
    stopReason: "toolUse",
  }),
  fauxAssistantMessage("Deleted a."),
];

type Question = MotokoEventOf<"approval:request">;
const codemodeItem = (items: readonly StreamItem[]) => toolItem(fold(items), "cm-1");

describe("a call of the model's the gate holds", () => {
  it("waits past nestedApprovalTimeoutMs, and a batch that decides it twice decides nothing", async () => {
    const deleted: string[] = [];
    const { faux, instance } = start(durableMemoryHost(), { deleted }, { nestedApprovalTimeoutMs: 20 });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "rm-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Deleted a."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Delete a", requestId: "1" });
    const [question] = asked(await readUntil(session, isAsked));
    const { toolCallId } = question!;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const approval = { toolCallId, approved: true };
    await expect(session.approve([approval, { ...approval, approved: false }])).rejects.toBeInstanceOf(TypeError);
    expect(await session.approve([approval])).toEqual([{ toolCallId, outcome: "applied" }]);
    await readUntil(session, isRunEnd);
    expect(deleted).toEqual(["a"]);
  });

  it("is already_decided for an approval that commits once another decided it and it ended", async () => {
    // Holds the commit of the next `approve`, which has then read the session already.
    let hold: { reached: () => void; released: Promise<void> } | undefined;
    const open = Harness.open;
    const opening = vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
      const harness = await open(...args);
      const commit = harness.commit.bind(harness);
      harness.commit = async (...given) => {
        const held = hold;
        hold = undefined;
        held?.reached();
        await held?.released;
        return commit(...given);
      };
      return harness;
    });
    onTestFinished(() => opening.mockRestore());
    const deleted: string[] = [];
    const { faux, instance } = start(durableMemoryHost(), { deleted });
    faux.setResponses([
      fauxAssistantMessage(
        ["a", "b"].map((key) => fauxToolCall("remove", { key }, { id: `rm-${key}` })),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Deleted both."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Delete a and b", requestId: "1" });
    const questions = asked(await readUntil(session, (_event, items) => asked(items).length === 2));
    const [a, b] = questions.map(({ toolCallId }) => ({ toolCallId, approved: true }));

    const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    hold = { reached: reach, released };
    const late = session.approve([a!, b!]);
    await reached;
    expect(await session.approve([a!])).toEqual([{ toolCallId: a!.toolCallId, outcome: "applied" }]);
    await readUntil(session, (event) => event.type === "tool:end" && event.toolCallId === a!.toolCallId);
    release();
    expect(await late).toEqual([
      { toolCallId: a!.toolCallId, outcome: "already_decided" },
      { toolCallId: b!.toolCallId, outcome: "applied" },
    ]);
    await readUntil(session, isRunEnd);
    expect(deleted).toEqual(["a", "b"]);
  });
});

describe("a nested call the gate holds", () => {
  it("is asked about under the script's call, decided after a restart, and the script carries on", async () => {
    const place = memoryPlace();
    const models = fauxModels();
    const deleted: string[] = [];
    const approvedBy: (ApprovedBy | undefined)[] = [];
    let { faux, instance } = start(durableMemoryHost(place), { deleted, approvedBy }, { models });
    faux.setResponses(deleteByScript);
    const { id } = await instance.createSession();
    let reader = follow(instance.session(id));
    await instance.session(id).submit({ text: "Delete a", requestId: "1" });
    const live = [...(await reader.until((items) => items.some(({ event }) => isAsked(event))))];
    const [question] = asked(live);
    const script = live.flatMap(({ event }) => (event.type === "tool:start" ? [event.toolCallId] : []));
    expect(script).toEqual([codemodeItem(live)!.toolCallId]);
    expect(question).toEqual<Question>({
      type: "approval:request",
      toolCallId: expect.stringMatching(new RegExp(`^${script[0]}/`)) as string,
      toolName: "remove",
      tier: "write",
      args: { key: "a" },
      parentToolCallId: script[0]!,
    });
    expect(fold(live)).toMatchObject({
      status: "awaiting_approval",
      pendingApprovals: [question!.toolCallId],
    });
    expect((await instance.listSessions()).map((info) => info.status)).toEqual(["awaiting_approval"]);
    expect(codemodeItem(live)).toMatchObject({
      status: "running",
      nestedApprovals: [{ toolCallId: question!.toolCallId, toolName: "remove", tier: "write", args: { key: "a" } }],
    });
    expect(deleted).toEqual([]);
    await expectEveryResumeFolds(instance.session(id), live);
    await reader.stop();
    await instance.close();

    ({ instance } = start(durableMemoryHost(place), { deleted, approvedBy }, { models }));
    reader = follow(instance.session(id));
    await reader.until((items) => asked(items).length > 0);
    expect(asked(reader.items)).toEqual([question]);
    expect((await instance.listSessions()).map((info) => info.status)).toEqual(["awaiting_approval"]);
    expect(await instance.session(id).approve([{ toolCallId: question!.toolCallId, approved: true }])).toEqual([
      { toolCallId: question!.toolCallId, outcome: "applied" },
    ]);
    const items = [...(await reader.until((read) => read.some(({ event }) => isRunEnd(event))))];

    expect(deleted).toEqual(["a"]);
    expect(approvedBy).toEqual(["operator"]);
    expect(settledTypes(items)).toEqual([
      "run:start",
      "user",
      "assistant:end",
      "tool:start",
      "approval:request",
      "approval:resolved",
      "tool:end",
      "assistant:end",
      "run:end",
    ]);
    expect(items.find(({ event }) => event.type === "approval:resolved")?.event).toEqual({
      type: "approval:resolved",
      toolCallId: question!.toolCallId,
      approved: true,
    });
    const end = items.find(({ event }) => event.type === "tool:end" && event.toolCallId === script[0])?.event;
    expect(end).toMatchObject({ type: "tool:end", toolName: "codemode", status: "ok" });
    expect(items.at(-1)?.event).toEqual({ type: "run:end", reason: "done" });
    expect(codemodeItem(items)).not.toHaveProperty("nestedApprovals");
    expect(fold(items)).toMatchObject({ status: "idle", pendingApprovals: [] });
    expect((await instance.listSessions()).map((info) => info.status)).toEqual(["idle"]);
    await expectEveryResumeFolds(instance.session(id), items);
    await reader.stop();
  });

  it("declined, fails the script's call with the decline and the operator's comment, and does not run", async () => {
    const deleted: string[] = [];
    const { faux, instance } = start(durableMemoryHost(), { deleted });
    faux.setResponses(deleteByScript);
    const { id } = await instance.createSession();
    const reader = follow(instance.session(id));
    await instance.session(id).submit({ text: "Delete a", requestId: "1" });
    await reader.until((items) => asked(items).length > 0);
    const [question] = asked(reader.items);
    await instance.session(id).approve([{ toolCallId: question!.toolCallId, approved: false, comment: "Keep a." }]);
    const items = [...(await reader.until((read) => read.some(({ event }) => isRunEnd(event))))];

    expect(deleted).toEqual([]);
    expect(items.find(({ event }) => event.type === "approval:resolved")?.event).toEqual({
      type: "approval:resolved",
      toolCallId: question!.toolCallId,
      approved: false,
      comment: "Keep a.",
    });
    expect(codemodeItem(items)).toMatchObject({
      status: "error",
      error: expect.stringContaining("This call was declined: Keep a.") as string,
    });
    expect(codemodeItem(items)).not.toHaveProperty("nestedApprovals");
    await expectEveryResumeFolds(instance.session(id), items);
    await reader.stop();
  });

  it.each([
    ["a script", "", []],
    ["a script with a timeout", '// @options: {"timeout_ms": 60000}\n', [expect.any(Number)]],
  ])(
    "lets its instance close idle while %s waits, and runs what the script did before only once",
    async (_, options, wakes) => {
      const deleted: string[] = [];
      let pauses = 0;
      const ports: Ports = {
        deleted,
        pause: async () => {
          pauses += 1;
        },
      };
      const { faux, instance, runtime } = start(durableMemoryHost(), ports, { closeIdleAfterMs: 40 });
      const code = `${options}await tools.pause({}); text(await tools.remove({ key: "a" }));`;
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("codemode", { code }, { id: "cm-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Deleted a."),
      ]);
      const { id } = await instance.createSession();
      await instance.session(id).submit({ text: "Delete a", requestId: "1" });
      const [question] = asked(await readUntil(instance.session(id), isAsked));
      await eventually(() => instance.state === "dormant");
      expect(deleted).toEqual([]);
      expect(runtime.inspect().instances.flatMap(({ wakeAt }) => wakeAt ?? [])).toEqual(wakes);

      await instance.session(id).approve([{ toolCallId: question!.toolCallId, approved: true }]);
      const items = await readUntil(instance.session(id), isRunEnd);
      expect(codemodeItem(items)).toMatchObject({ status: "ok" });
      expect({ deleted, pauses }).toEqual({ deleted: ["a"], pauses: 1 });
    },
  );

  it("keeps its instance open while a tool other than code mode awaits it", async () => {
    const idle = 40;
    const deleted: string[] = [];
    const tidy = defineTool({
      name: "tidy",
      description: "Delete note a",
      parameters: { type: "object", properties: {} },
      async execute(_args, api, context) {
        const { isError } = await api.executeTool("remove", { key: "a" }, context);
        return { output: [{ type: "text", text: isError ? "kept" : "tidied" }] };
      },
    });
    const { faux, instance } = start(
      durableMemoryHost(),
      { deleted },
      { closeIdleAfterMs: idle, extension: defineExtension({ name: "tidy", tools: [tidy] }) },
    );
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("tidy", {}, { id: "t-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Tidied."),
    ]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Tidy up", requestId: "1" });
    const [question] = asked(await readUntil(instance.session(id), isAsked));
    await new Promise((resolve) => setTimeout(resolve, idle * 5));
    expect(instance.state).toBe("open");

    await instance.session(id).approve([{ toolCallId: question!.toolCallId, approved: true }]);
    await readUntil(instance.session(id), isRunEnd);
    await eventually(() => instance.state === "dormant");
    expect(deleted).toEqual(["a"]);
  });

  it("fails the script's call with no decision by its deadline, and its question ends then", async () => {
    const deleted: string[] = [];
    const { promise: pausing, resolve: paused } = Promise.withResolvers<void>();
    const { promise: resumed, resolve: resume } = Promise.withResolvers<void>();
    const ports: Ports = {
      deleted,
      pause: () => {
        paused();
        return resumed;
      },
    };
    const { faux, instance } = start(durableMemoryHost(), ports, { nestedApprovalTimeoutMs: 100 });
    let read: unknown;
    const code = [
      'const why = await tools.remove({ key: "a" }).then(String, (error) => error.message);',
      "await tools.pause({});",
      "text(why);",
    ].join("\n");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("codemode", { code }, { id: "cm-1" }), { stopReason: "toolUse" }),
      (request) => {
        read = request.messages.at(-1);
        return fauxAssistantMessage("Nobody decided.");
      },
    ]);
    const session = instance.session((await instance.createSession()).id);
    const reader = follow(session);
    await session.submit({ text: "Delete a", requestId: "1" });
    try {
      await pausing;
      const lapsed = { approved: false, comment: "No decision arrived in time." };
      const ended = (items: readonly StreamItem[]) => items.some(({ event }) => event.type === "approval:resolved");
      const live = [...(await reader.until(ended, 2_000))];
      const [question] = asked(live);
      expect(question).toMatchObject({
        toolName: "remove",
        args: { key: "a" },
        parentToolCallId: codemodeItem(live)!.toolCallId,
      });
      expect(live.find(({ event }) => event.type === "approval:resolved")?.event).toEqual({
        type: "approval:resolved",
        toolCallId: question!.toolCallId,
        ...lapsed,
      });
      expect(fold(live)).toMatchObject({ status: "running", pendingApprovals: [] });
      expect((await instance.listSessions()).map((info) => info.status)).toEqual(["running"]);
      expect(codemodeItem(live)).toMatchObject({
        status: "running",
        nestedApprovals: [{ toolCallId: question!.toolCallId, args: { key: "a" }, approval: lapsed }],
      });
      await expect(session.approve([{ toolCallId: question!.toolCallId, approved: true }])).rejects.toBeInstanceOf(
        ApprovalNotPendingError,
      );
      await expectEveryResumeFolds(session, live);
    } finally {
      resume();
    }
    await reader.until((items) => items.some(({ event }) => isRunEnd(event)));
    expect(deleted).toEqual([]);
    expect(read).toMatchObject({
      role: "toolResult",
      isError: false,
      content: expect.arrayContaining([{ type: "text", text: "No decision arrived in time." }]) as unknown,
    });
    await reader.stop();
  });

  it("refuses a deadline that is not a positive number of milliseconds", () => {
    const { models } = fauxModels();
    for (const nestedApprovalTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const options = { agents: [notes], host: durableMemoryHost(), models, ports: { deleted: [] } };
      expect(() => createPiRuntime({ ...options, nestedApprovalTimeoutMs })).toThrow(TypeError);
    }
  });

  it("lets its instance close idle once its deadline passed and the script's call ended", async () => {
    const idle = 40;
    const deleted: string[] = [];
    const { faux, instance } = start(
      durableMemoryHost(),
      { deleted },
      { closeIdleAfterMs: idle, nestedApprovalTimeoutMs: 100 },
    );
    faux.setResponses(deleteByScript);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Delete a", requestId: "1" });
    await readUntil(instance.session(id), isRunEnd);
    await eventually(() => instance.state === "dormant");
    expect(deleted).toEqual([]);
  });
});
