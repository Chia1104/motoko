// Each test expects what the durable docs' "What it runs" says under "What the model is told": what a request tells the
// model of the agent's instructions and the session's tools, and the log's system entries it reads them from.
import type { Message, Tool } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";

import { contextTokens, planCompaction } from "../src/compaction.ts";
import { createDurableRuntime, memorySessionStore } from "../src/index.ts";
import type { SessionStore } from "../src/index.ts";
import { messagesOf, systemChange } from "../src/log.ts";
import type { Entry, LoggedEntry } from "../src/log.ts";

import { read, runEnds } from "./helpers.ts";

const lookup = defineTool({
  name: "lookup",
  description: "Look a word up",
  tier: "read",
  parameters: z.object({ word: z.string(), language: z.string().optional() }),
  execute: async ({ word }) => ({ text: `${word}: a word` }),
});
const note = defineTool({
  name: "note",
  description: "Write a note",
  tier: "read",
  parameters: z.object({ text: z.string() }),
  execute: async () => ({ text: "noted" }),
});
const reader = defineAgent({ kind: "reader", instructions: "You look things up.", tools: [lookup, note] });

/** Runs a session of `agent` on `replies`, with every request's messages as the provider got them, as JSON. */
async function withReader(
  replies: readonly FauxResponseStep[],
  body: (reader: {
    session: ReturnType<ReturnType<ReturnType<typeof createDurableRuntime>["get"]>["session"]>;
    requests: string[][];
  }) => Promise<void>,
  { store = memorySessionStore(), agent = reader }: { store?: SessionStore; agent?: typeof reader } = {},
): Promise<void> {
  const faux = fauxProvider();
  const requests: string[][] = [];
  faux.setResponses(
    replies.map((reply): FauxResponseStep => (context, options, state, model) => {
      requests.push(context.messages.map((message) => JSON.stringify(message)));
      return typeof reply === "function" ? reply(context, options, state, model) : reply;
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = createDurableRuntime({
    agents: [agent],
    store,
    models,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    ports: {},
  });
  try {
    const instance = runtime.get(agent, "a");
    const { id } = await instance.createSession();
    await body({ session: instance.session(id), requests });
  } finally {
    await runtime.close();
  }
}

const parse = (json: string) => JSON.parse(json) as Message;
const systemsOf = (request: readonly string[]) => request.map(parse).filter((message) => message.role === "system");

describe("what the durable runtime tells the model before the conversation", () => {
  it("tells the model its instructions and tools in the first request, and leads every later one with the same", async () => {
    const replies = [
      fauxAssistantMessage(fauxToolCall("lookup", { word: "apple" }, { id: "l-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("An apple is a fruit."),
      fauxAssistantMessage("Hello."),
    ];
    await withReader(replies, async ({ session, requests }) => {
      await session.submit({ text: "What is an apple?", requestId: "m1" });
      await read(session, runEnds(1)).done;
      await session.submit({ text: "Hi", requestId: "m2" });
      await read(session, runEnds(2)).done;
      expect(requests).toHaveLength(3);
      const [baseline] = systemsOf(requests[0]!);
      expect(baseline).toMatchObject({
        role: "system",
        content: "",
        sections: { "runtime:agent": "You look things up." },
        toolsAdded: [
          { name: "lookup", description: "Look a word up" },
          { name: "note", description: "Write a note" },
        ],
      });
      expect(requests.map((request) => request.map((json) => parse(json).role))).toEqual([
        ["system", "user"],
        ["system", "user", "assistant", "toolResult"],
        ["system", "user", "assistant", "toolResult", "assistant", "user"],
      ]);
      // Each request starts with the one before it, so it keeps that one's cached prefix.
      expect(requests[1]!.slice(0, 2)).toEqual(requests[0]);
      expect(requests[2]!.slice(0, 4)).toEqual(requests[1]);
    });
  });

  it("sends only the tools that changed, after what the model read before", async () => {
    const replies = [fauxAssistantMessage("One."), fauxAssistantMessage("Two."), fauxAssistantMessage("Three.")];
    await withReader(replies, async ({ session, requests }) => {
      await session.submit({ text: "First", requestId: "m1" });
      await read(session, runEnds(1)).done;
      await session.configure({ tools: { remove: ["note"] } });
      await session.submit({ text: "Second", requestId: "m2" });
      await read(session, runEnds(2)).done;
      await session.configure({ tools: null });
      await session.submit({ text: "Third", requestId: "m3" });
      await read(session, runEnds(3)).done;
      expect(requests[1]!.slice(0, 2)).toEqual(requests[0]);
      expect(requests[2]!.slice(0, requests[1]!.length)).toEqual(requests[1]);
      expect(requests[1]!.map(parse).at(-1)).toMatchObject({ role: "system", toolsRemoved: [{ name: "note" }] });
      expect(requests[1]!.map(parse).at(-1)).not.toHaveProperty("toolsAdded");
      const added = requests[2]!.map(parse).at(-1);
      expect(added).toMatchObject({ role: "system", toolsAdded: [{ name: "note", description: "Write a note" }] });
      expect(added).not.toHaveProperty("sections");
      expect(requests.map((request) => systemsOf(request).length)).toEqual([1, 2, 3]);
    });
  });

  it("reads the tools it sent back as they were sent from a store that reorders an object's keys", async () => {
    const memory = memorySessionStore();
    const sorted = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(sorted)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(
              Object.entries(value)
                .toSorted(([a], [b]) => a.length - b.length || (a < b ? -1 : 1))
                .map(([key, item]) => [key, sorted(item)]),
            )
          : value;
    // As a native JSON column may, such as MySQL's JSON type: by the key's length, then its bytes.
    const store: SessionStore = {
      ...memory,
      entries: async (scope, id, after) => sorted(await memory.entries(scope, id, after)) as LoggedEntry[],
    };
    const replies = [
      fauxAssistantMessage(fauxToolCall("lookup", { word: "apple" }, { id: "l-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("An apple is a fruit."),
    ];
    await withReader(
      replies,
      async ({ session, requests }) => {
        await session.submit({ text: "What is an apple?", requestId: "m1" });
        await read(session, runEnds(1)).done;
        expect(requests).toHaveLength(2);
        expect(systemsOf(requests[1]!)).toHaveLength(1);
        expect(requests[1]![0]).toBe(requests[0]![0]);
      },
      { store },
    );
  });

  it("tells an agent with no instructions and no tools so at first, so a tool added later goes after it", async () => {
    const plain = defineAgent({ kind: "plain", instructions: "", tools: [lookup] });
    const replies = [fauxAssistantMessage("One."), fauxAssistantMessage("Two.")];
    await withReader(
      replies,
      async ({ session, requests }) => {
        await session.configure({ tools: [] });
        await session.submit({ text: "First", requestId: "m1" });
        await read(session, runEnds(1)).done;
        await session.configure({ tools: null });
        await session.submit({ text: "Second", requestId: "m2" });
        await read(session, runEnds(2)).done;
        expect(requests[0]!.map(parse)).toMatchObject([
          { role: "system", content: "", sections: { "runtime:agent": "" } },
          { role: "user" },
        ]);
        expect(requests[1]!.slice(0, 2)).toEqual(requests[0]);
        expect(requests[1]!.map(parse).at(-1)).toMatchObject({ role: "system", toolsAdded: [{ name: "lookup" }] });
      },
      { agent: plain },
    );
  });
});

const tool = (name: string, description = `The ${name} tool`): Tool => ({
  name,
  description,
  parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
});

const logOf = (...entries: Entry[]): LoggedEntry[] => entries.map((entry, index) => ({ seq: index + 1, entry }));
const user = (text: string, at: number): Entry => ({ type: "user", text, at, submissionId: `s-${at}` });
const reply = (text: string): Entry => ({ type: "assistant", message: fauxAssistantMessage(text) });

/** `log` with the system entry `systemChange` plans for it, as the request that sends it reads it. */
function planned(log: readonly LoggedEntry[], instructions: string, tools: readonly Tool[]) {
  const system = systemChange(log, instructions, tools, 9_000);
  const sent = system === undefined ? log : [...log, { seq: (log.at(-1)?.seq ?? 0) + 1, entry: system }];
  return { system, sent, messages: messagesOf(sent) };
}

describe("the system entries of a durable session's log", () => {
  it("tells everything in the first, and nothing for the same tools in another order", () => {
    const first = planned(logOf(user("Hi", 1)), "Be brief.", [tool("a"), tool("b")]);
    expect(first.system).toEqual({
      type: "system",
      instructions: "Be brief.",
      toolsAdded: [
        { name: "a", description: "The a tool", parameters: JSON.stringify(tool("a").parameters) },
        { name: "b", description: "The b tool", parameters: JSON.stringify(tool("b").parameters) },
      ],
      at: 9_000,
    });
    expect(first.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(systemChange([...first.sent], "Be brief.", [tool("b"), tool("a")], 9_001)).toBeUndefined();
  });

  it("removes and adds a redefined tool, and sends changed instructions as their section's update", () => {
    const { sent } = planned(logOf(user("Hi", 1)), "Be brief.", [tool("a"), tool("b")]);
    const log = [...sent, { seq: sent.length + 1, entry: reply("Hello.") }];
    expect(systemChange(log, "Be thorough.", [tool("a"), tool("b", "Another b")], 9_001)).toEqual({
      type: "system",
      instructions: "Be thorough.",
      toolsRemoved: ["b"],
      toolsAdded: [{ name: "b", description: "Another b", parameters: JSON.stringify(tool("b").parameters) }],
      at: 9_001,
    });
    expect(systemChange(log, "", [tool("a"), tool("b")], 9_001)).toEqual({
      type: "system",
      instructions: "",
      at: 9_001,
    });
  });

  it("leads with the first system entry of a log whose earlier entries have none", () => {
    const { messages } = planned(logOf(user("Hi", 1), reply("Hello."), user("Again", 2)), "Be brief.", [tool("a")]);
    expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(messages[0]).toMatchObject({ sections: { "runtime:agent": "Be brief." }, toolsAdded: [{ name: "a" }] });
  });

  it("tells everything again after a compaction, and leaves out the system entries the compaction kept", () => {
    const { sent } = planned(logOf(user("Hi", 1)), "Be brief.", [tool("a"), tool("b")]);
    const grown = [...sent, { seq: 3, entry: reply("Hello.") }, { seq: 4, entry: user("More", 4) }];
    const changed = planned(grown, "Be brief.", [tool("a")]);
    expect(changed.system).toEqual({ type: "system", toolsRemoved: ["b"], at: 9_000 });
    const compacted = [
      ...changed.sent,
      { seq: 6, entry: reply("Sure.") },
      {
        seq: 7,
        entry: { type: "compaction", summary: "They said hi.", firstKept: 4, reason: "manual", at: 7 } as Entry,
      },
    ];
    expect(messagesOf(compacted).map((message) => message.role)).toEqual(["user", "user", "assistant"]);
    const after = planned(compacted, "Be brief.", [tool("a")]);
    expect(after.system).toMatchObject({ instructions: "Be brief.", toolsAdded: [{ name: "a" }] });
    expect(after.messages.map((message) => message.role)).toEqual(["system", "user", "user", "assistant"]);
    expect(after.messages.filter((message) => message.role === "system")).toHaveLength(1);
  });

  it("counts the tools it told in the tokens a compaction keeps and cuts at", () => {
    // Each tool alone is about 30,000 estimated tokens, past what a compaction keeps by default.
    const big = (name: string) => tool(name, "apples and pears ".repeat(6_200));
    const { sent } = planned(logOf(user("Hi", 1)), "Be brief.", [big("a")]);
    const grown = [...sent, { seq: 3, entry: reply("Hello.") }, { seq: 4, entry: user("More", 4) }];
    const swapped = planned(grown, "Be brief.", [big("b")]);
    const log = [...swapped.sent, { seq: 6, entry: reply("Sure.") }, { seq: 7, entry: user("Again", 7) }];
    expect(contextTokens(log)).toBeGreaterThan(60_000);
    expect(planCompaction(log, 20_000)).toMatchObject({ firstKept: 6 });
  });
});
