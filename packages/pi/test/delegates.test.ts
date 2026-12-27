// Each test expects what the core docs' "Delegates" says.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory, FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { StorageWrite } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDelegate, defineTool, scopeKey, SessionNotFoundError } from "@chia1104/motoko-core";
import type { MotokoSession } from "@chia1104/motoko-core";
import type { MotokoSessionView } from "@chia1104/motoko-wire";

import type { MotokoHost } from "../src/index.ts";

import {
  after,
  asked,
  crashingHost,
  durableMemoryHost,
  erasingHost,
  eventually,
  fauxModels,
  fold,
  held,
  isAsked,
  isRunEnd,
  lookup,
  memoryHost,
  memoryPlace,
  nextUntil,
  offered,
  openRuntime,
  readUntil,
  remove,
  toolItem,
} from "./helpers.ts";
import type { MemoryPlace, Ports } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;

const researcher = defineAgent<Ports>({
  kind: "researcher",
  instructions: "You research notes.",
  tools: [lookup, remove],
  policy: { requiresApproval: ["write"] },
});

const research = defineDelegate({
  name: "research",
  description: "Hand a research task to the researcher",
  label: "Research",
  tier: "delegate",
  agent: researcher,
});

const note = defineTool({
  name: "note",
  description: "Write a note",
  tier: "read",
  parameters: z.object({ text: z.string() }),
  async execute({ text }) {
    return { text: `noted ${text}` };
  },
});

const notes = defineAgent<Ports>({
  kind: "notes",
  instructions: "You keep notes.",
  tools: [note, research],
});

type Role = "parent" | "child";

function script(faux: ReturnType<typeof fauxModels>["faux"], steps: Record<Role, FauxResponseStep[]>) {
  const requests: Record<Role, Message[][]> = { parent: [], child: [] };
  const respond: FauxResponseFactory = async (request, options, state, model) => {
    const role: Role = getCurrentSystemPrompt(request.messages).includes(researcher.instructions) ? "child" : "parent";
    requests[role].push(request.messages);
    const step = steps[role].shift();
    if (step === undefined) throw new Error(`No ${role} response left`);
    return typeof step === "function" ? step(request, options, state, model) : step;
  };
  faux.setResponses(Array.from({ length: 32 }, () => respond));
  return requests;
}

const runsWith = { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" };

const delegateCall = (task: string, id = "d-1") =>
  fauxAssistantMessage(fauxToolCall("research", { task }, { id }), { stopReason: "toolUse" });

const toolCall = (name: string, id: string) =>
  fauxAssistantMessage(fauxToolCall(name, { key: "a" }, { id }), { stopReason: "toolUse" });

const lastOf = (requests: Message[][], index: number) => requests[index]?.at(-1);

async function withChild(parent: MotokoSession, given = "d-1"): Promise<MotokoSessionView> {
  return fold(
    await readUntil(parent, (_event, read) => {
      return toolItem(fold(read), given)?.children !== undefined;
    }),
  );
}

const childOf = async (parent: MotokoSession, given = "d-1") =>
  toolItem(await withChild(parent, given), given)!.children![0]!.sessionId;

function setup(host = memoryHost()) {
  const { faux, models, model } = fauxModels();
  const ports: Ports = { deleted: [] };
  const runtime = openRuntime({ agents: [notes], host, models, ports, defaultModel: model });
  return { faux, ports, runtime, instance: runtime.get(notes, "alice") };
}

describe("a delegate", () => {
  it("offers each session only its own agent's tools and instructions", async () => {
    const { faux, instance } = setup();
    const requests = script(faux, {
      parent: [delegateCall("Find a"), fauxAssistantMessage("Done.")],
      child: [fauxAssistantMessage("a is apples")],
    });
    expect(await instance.session((await instance.createSession()).id).settings()).toEqual({
      ...runsWith,
      tools: ["note", "research"],
    });
    const parent = instance.session((await instance.createSession({ tools: ["research"] })).id);
    expect(await parent.settings()).toEqual({ ...runsWith, tools: ["research"] });
    await parent.submit({ text: "What is a?", requestId: "1" });
    await readUntil(parent, isRunEnd);

    const top = requests.parent[0]!;
    expect(offered(top)).toEqual(["research"]);
    expect(getCurrentSystemPrompt(top)).toContain(notes.instructions);
    expect(getCurrentSystemPrompt(top)).not.toContain(researcher.instructions);
    const sub = requests.child[0]!;
    expect(offered(sub)).toEqual(["lookup", "remove"]);
    expect(getCurrentSystemPrompt(sub)).toContain(researcher.instructions);
    expect(getCurrentSystemPrompt(sub)).not.toContain(notes.instructions);
    expect(await instance.session(await childOf(parent)).settings()).toEqual({
      ...runsWith,
      tools: ["lookup", "remove"],
    });
  });

  it("runs the sub-agent on its own model when it names one, else on its parent's", async () => {
    const { faux, models } = fauxModels({ models: [{ id: "main" }, { id: "small" }] });
    const main = { provider: faux.provider.id, modelId: "main" };
    const small = { provider: faux.provider.id, modelId: "small" };
    const pinned = defineAgent<Ports>({ kind: "pinned", instructions: "You answer briefly.", tools: [], model: small });
    const brief = defineAgent<Ports>({
      kind: "brief",
      instructions: "You keep brief notes.",
      tools: [defineDelegate({ name: "research", description: "Research", tier: "delegate", agent: pinned })],
    });
    const runtime = openRuntime({ agents: [notes, brief], host: memoryHost(), models, ports: { deleted: [] } });
    const used: string[] = [];
    const reply =
      (text: string): FauxResponseFactory =>
      (_request, _options, _state, model) => {
        used.push(model.id);
        return fauxAssistantMessage(text);
      };
    for (const agent of [notes, brief]) {
      used.length = 0;
      faux.setResponses([
        (_request, _options, _state, model) => {
          used.push(model.id);
          return delegateCall("Find a");
        },
        reply("a is apples"),
        reply("Done."),
      ]);
      const instance = runtime.get(agent, "alice");
      const parent = instance.session((await instance.createSession({ model: main })).id);
      await parent.submit({ text: "What is a?", requestId: "1" });
      await readUntil(parent, isRunEnd);
      expect(used).toEqual(agent === notes ? ["main", "main", "main"] : ["main", "small", "main"]);
    }
  });

  it("shows its call running, with its child, to a client that attaches while it waits", async () => {
    const { faux, instance } = setup();
    const answer = held("a is apples");
    script(faux, { parent: [delegateCall("Find a"), fauxAssistantMessage("Done.")], child: [answer.step] });
    const parent = instance.session((await instance.createSession()).id);
    await parent.submit({ text: "What is a?", requestId: "1" });
    await answer.started;

    const view = await withChild(parent);
    expect(view).toMatchObject({ status: "running", pendingApprovals: [] });
    const call = toolItem(view, "d-1")!;
    expect(call.status).toBe("running");
    expect(call.children).toEqual([{ key: "researcher", sessionId: expect.any(String), agent: "researcher" }]);

    answer.release();
    expect(toolItem(fold(await readUntil(parent, isRunEnd)), "d-1")).toMatchObject({ status: "ok" });
  });

  it("is decided in the child after a close and reopen, and completes the parent exactly once", async () => {
    const place = memoryPlace();
    const { faux, ports, runtime } = setup(durableMemoryHost(place));
    const requests = script(faux, {
      parent: [delegateCall("Delete a"), fauxAssistantMessage("Done.")],
      child: [toolCall("remove", "rm-1"), fauxAssistantMessage("a is gone")],
    });
    const first = runtime.get(notes, "alice");
    const parentId = (await first.createSession()).id;
    await first.session(parentId).submit({ text: "Delete a", requestId: "1" });
    const childId = await childOf(first.session(parentId));
    const [question] = asked(await readUntil(first.session(childId), isAsked));
    const { toolCallId } = question!;
    await first.close();

    const again = runtime.get(notes, "alice");
    expect(fold(await readUntil(again.session(childId), isAsked))).toMatchObject({
      status: "awaiting_approval",
      pendingApprovals: [toolCallId],
    });
    await again.session(childId).approve([{ toolCallId, approved: true }]);
    await readUntil(again.session(parentId), isRunEnd);
    expect(ports.deleted).toEqual(["a"]);
    expect(lastOf(requests.parent, 1)).toMatchObject({ content: [{ type: "text", text: "a is gone" }] });
    expect(faux.state.callCount).toBe(4);
    await again.close();
    expect(await stored(place, notes, "alice")).toEqual({ children: 1, submissions: 1 });
  });

  it("does not gate a call that started, whatever its session's rule says by then, also across a reopen", async () => {
    const place = memoryPlace();
    const { faux, runtime } = setup(durableMemoryHost(place));
    const answer = held("ignored: the close stops this request");
    const requests = script(faux, {
      parent: [delegateCall("Find a"), fauxAssistantMessage("Done.")],
      child: [answer.step, fauxAssistantMessage("a is apples")],
    });
    const first = runtime.get(notes, "alice");
    const parentId = (await first.createSession()).id;
    await first.session(parentId).submit({ text: "What is a?", requestId: "1" });
    await answer.started;
    await first.session(parentId).configure({ requiresApproval: ["delegate"] });
    await first.close();

    const again = runtime.get(notes, "alice");
    const items = await readUntil(again.session(parentId), isRunEnd);
    expect(items.some((item) => item.event.type === "approval:request")).toBe(false);
    expect(toolItem(fold(items), "d-1")).toMatchObject({ status: "ok" });
    expect(lastOf(requests.parent, 1)).toMatchObject({ content: [{ type: "text", text: "a is apples" }] });
    await again.close();
    expect(await stored(place, notes, "alice")).toEqual({ children: 1, submissions: 1 });
  });

  it("gates a later call that reuses a finished delegate call's id, and it is decided as any other", async () => {
    const { faux, instance } = setup();
    script(faux, {
      parent: [
        delegateCall("Find a"),
        fauxAssistantMessage("a is apples."),
        fauxAssistantMessage(fauxToolCall("note", { text: "a" }, { id: "d-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Noted."),
      ],
      child: [fauxAssistantMessage("a is apples")],
    });
    const parent = instance.session((await instance.createSession({ requiresApproval: ["read"] })).id);
    await parent.submit({ text: "What is a?", requestId: "1" });
    const first = toolItem(fold(await readUntil(parent, isRunEnd)), "d-1")!;
    await parent.submit({ text: "Note it.", requestId: "2" });
    const read = await readUntil(
      parent,
      (event, read) => event.type === "approval:request" && read.some((item) => item.event.type === "run:end"),
    );
    const { toolCallId } = toolItem(fold(read), "d-1")!;
    expect(toolCallId).not.toBe(first.toolCallId);
    expect(asked(read)).toMatchObject([{ toolCallId, toolName: "note" }]);
    expect(await parent.approve([{ toolCallId, approved: true }])).toEqual([{ toolCallId, outcome: "applied" }]);
    const done = fold(
      await readUntil(
        parent,
        (event, read) => isRunEnd(event) && read.filter((item) => isRunEnd(item.event)).length === 2,
      ),
    );
    expect(done.items.at(-1)).toMatchObject({ kind: "assistant", text: "Noted." });
    expect(toolItem(done, "d-1")).toMatchObject({ toolCallId, status: "ok", approval: { approved: true } });
    expect(done.items).toContainEqual(first);
  });

  it("returns an error result when its child is aborted, and the parent's run goes on", async () => {
    const { faux, instance } = setup();
    const answer = held("never read");
    const requests = script(faux, {
      parent: [delegateCall("Find a"), fauxAssistantMessage("The researcher was stopped.")],
      child: [answer.step],
    });
    const parent = instance.session((await instance.createSession()).id);
    await parent.submit({ text: "What is a?", requestId: "1" });
    await answer.started;
    const child = instance.session(await childOf(parent));

    await child.abort();
    const view = fold(await readUntil(parent, isRunEnd));
    expect(lastOf(requests.parent, 1)).toMatchObject({ role: "toolResult", toolCallId: "d-1", isError: true });
    expect(JSON.stringify(lastOf(requests.parent, 1))).toContain("aborted");
    expect(toolItem(view, "d-1")).toMatchObject({ status: "error" });
    expect(view.items.at(-1)).toMatchObject({ kind: "assistant", text: "The researcher was stopped." });
    expect(fold(await readUntil(child, isRunEnd)).items.at(-1)).toMatchObject({ kind: "notice", reason: "aborted" });
  });

  it("takes its own child sessions with it when its parent is deleted, ending their readers and erasing parents first", async () => {
    const { host, asked: erased } = erasingHost();
    const models = fauxModels();
    const chief = defineAgent<Ports>({
      kind: "chief",
      instructions: "You hand notes out.",
      tools: [defineDelegate({ name: "assign", description: "Assign notes", tier: "delegate", agent: notes })],
    });
    const runtime = openRuntime({
      agents: [chief],
      host,
      models: models.models,
      ports: { deleted: [] },
      defaultModel: models.model,
    });
    const instance = runtime.get(chief, "alice");
    const answer = held("never read");
    models.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("assign", { task: "Note a" }, { id: "a-1" }), { stopReason: "toolUse" }),
      delegateCall("Find a"),
      answer.step,
    ]);
    const top = instance.session((await instance.createSession()).id);
    await top.submit({ text: "Note a.", requestId: "1" });
    await answer.started;
    const child = instance.session(await childOf(top, "a-1"));
    const grandchild = instance.session(await childOf(child));
    const reader = grandchild.events()[Symbol.asyncIterator]();
    await nextUntil(reader, (result) => result.value?.event.type === "user");
    const ended = nextUntil(reader, (result) => result.done === true);

    await top.delete();
    await ended;
    await expect(child.settings()).rejects.toBeInstanceOf(SessionNotFoundError);
    await expect(grandchild.settings()).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(await instance.listSessions()).toEqual([]);
    expect(erased).toEqual([[Number(top.id), Number(child.id), Number(grandchild.id)]]);
    await instance.close();
  });
});

async function stored(place: MemoryPlace, agent: { kind: string }, name: string) {
  const storage = place.storages.get(scopeKey({ kind: agent.kind, name }))!;
  const conversations = (await storage.scanConversations({}, 100, undefined, context)).items;
  const children = conversations.filter((conversation) => conversation.owner !== undefined);
  let submissions = 0;
  for (const child of children) {
    submissions += (await storage.scanSubmissions({ conversationId: child.id }, 100, undefined, context)).items.length;
  }
  return { children: children.length, submissions };
}

const makesChild = (writes: readonly StorageWrite[]) =>
  writes.some((write) => write.type === "conversation" && write.value.owner !== undefined);
const submitsTask = (writes: readonly StorageWrite[]) =>
  writes.some((write) => write.type === "submission" && write.value.requestId?.startsWith("delegate:") === true);
const council = defineDelegate({
  name: "council",
  description: "Ask two researchers",
  tier: "delegate",
  parameters: z.object({ question: z.string() }),
  agents: [researcher],
  start: async ({ question }) => ({
    tasks: ["red", "green"].map((key) => ({
      agent: researcher,
      key,
      task: `${key}: ${question}`,
      thinkingLevel: "off" as const,
      maxTurns: 3,
    })),
  }),
  finish: async (_args, { answers }) => ({ text: answers.map(({ key, text }) => `${key}: ${text}`).join("; ") }),
});
const chair = defineAgent<Ports>({ kind: "chair", instructions: "You chair the council.", tools: [council] });

describe("a delegate's call cut off by a crash", () => {
  it.each([
    ["the commit that makes the children", () => makesChild],
    ["the first commit after the children are made", () => after(makesChild)],
    ["the commit that submits the first task", () => submitsTask],
    ["the first commit after the first task is submitted", () => after(submitsTask)],
  ])("at %s makes each task's child and submission once when the instance recovers", async (_point, crashes) => {
    const place = memoryPlace();
    const models = fauxModels();
    const open = (host: MotokoHost) =>
      openRuntime({
        agents: [chair],
        host,
        models: models.models,
        ports: { deleted: [] },
        defaultModel: models.model,
        settings: { retry: { baseDelayMs: 1 } },
      });
    const runtime = open(crashingHost(place, crashes()));
    const requests = script(models.faux, {
      parent: [
        fauxAssistantMessage(fauxToolCall("council", { question: "Which?" }, { id: "d-1" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Done."),
      ],
      child: Array.from({ length: 4 }, () => fauxAssistantMessage("apples")),
    });
    const first = runtime.get(chair, "alice");
    const { id } = await first.createSession({ thinkingLevel: "high" });
    await first.session(id).submit({ text: "Which?", requestId: "1" });
    await eventually(() => first.state === "failed");
    await runtime.close();

    const again = open(durableMemoryHost(place)).get(chair, "alice");
    const call = toolItem(fold(await readUntil(again.session(id), isRunEnd)), "d-1");
    expect(call).toMatchObject({ status: "ok", children: [{ key: "red" }, { key: "green" }] });
    for (const { sessionId } of call!.children!) {
      expect(await again.session(sessionId).settings()).toMatchObject({ thinkingLevel: "off", maxTurns: 3 });
    }
    expect(lastOf(requests.parent, requests.parent.length - 1)).toMatchObject({
      content: [{ type: "text", text: "red: apples; green: apples" }],
    });
    await again.close();
    expect(await stored(place, chair, "alice")).toEqual({ children: 2, submissions: 2 });
  });
});
