// Each test expects what the pi docs' "Context" says.

import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDelegate, defineTool } from "@chia1104/motoko-core";
import type { DeliverReply, OutgoingReply } from "@chia1104/motoko-core";
import type { StreamItem } from "@chia1104/motoko-wire";

import { defineContext } from "../src/index.ts";
import type { AppExtension, ContextInput, MotokoHost, SystemContext } from "../src/index.ts";

import {
  call,
  countingHost,
  durableMemoryHost,
  fauxModels,
  isRunEnd,
  memoryPlace,
  openRuntime,
  readUntil,
  recorded,
} from "./helpers.ts";
import type { MemoryPlace } from "./helpers.ts";

const look = defineTool({
  name: "look",
  description: "Look",
  tier: "read",
  replay: "safe",
  parameters: z.object({}),
  async execute() {
    return { text: "seen" };
  },
});

const researcher = defineAgent({ kind: "researcher", instructions: "You research.", tools: [] });
const research = defineDelegate({ name: "research", description: "Research", tier: "read", agent: researcher });
const writer = defineAgent({ kind: "writer", instructions: "You write.", tools: [look, research] });

interface StartOptions {
  readonly place?: MemoryPlace;
  readonly host?: MotokoHost;
  readonly extensions: () => readonly AppExtension[];
  readonly deliverReply?: DeliverReply;
}

function start({ place = memoryPlace(), host = durableMemoryHost(place), extensions, deliverReply }: StartOptions) {
  const models = fauxModels();
  const requests: (readonly Message[])[] = [];
  const runtime = openRuntime({
    agents: [writer],
    host,
    models: models.models,
    ports: {},
    defaultModel: models.model,
    extensionsFor: extensions,
    ...(deliverReply !== undefined && { deliverReply }),
  });
  const script = (steps: readonly FauxResponseStep[]) => models.faux.setResponses(recorded(steps, requests).respond);
  return { runtime, instance: runtime.get(writer, "alice"), script, requests };
}

const answer = (text: string) => fauxAssistantMessage(text);
const textOf = (message: Message): string => {
  if (message.role === "system") return "";
  const { content } = message;
  return typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("|");
};

const users = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "user").map((message) => textOf(message));

const userEvents = (items: readonly StreamItem[]) =>
  items.flatMap((item) => (item.event.type === "user" ? [item.event.text] : []));

const untilRunEnds = (count: number) => (_event: unknown, items: readonly StreamItem[]) =>
  items.filter((item) => isRunEnd(item.event)).length === count;

describe("defineContext", () => {
  it("refuses a name that cannot tag what it adds, and a context with nothing to add", () => {
    expect(() => defineContext({ name: "Memory", input: () => "x" })).toThrow(TypeError);
    expect(() => defineContext({ name: "my memory", input: () => "x" })).toThrow(TypeError);
    expect(() => defineContext({ name: "memory" })).toThrow(/needs a `system`, an `input` or both/);
    expect(() => defineContext({ name: "instructions", system: () => "x" })).toThrow(/pi-durable's own section/);
    expect(defineContext({ name: "memory-2", system: () => "x" }).extension.name).toBe("memory-2");
  });
});

describe("a context's system", () => {
  it("renders before each request with the session's metadata, tagged, before the agent's instructions", async () => {
    const seen: SystemContext[] = [];
    const project = defineContext({
      name: "project",
      system(request) {
        seen.push(request);
        const name = request.session.metadata?.project;
        return typeof name === "string" ? `Project: ${name}` : undefined;
      },
    });
    const { instance, script, requests } = start({ extensions: () => [project] });
    script([call("look", {}, "l-1"), answer("done"), answer("again")]);
    const { id } = await instance.createSession({ metadata: { project: "Atlas" } });
    const session = instance.session(id);
    await session.submit({ text: "Go", requestId: "1" });
    await readUntil(session, isRunEnd);

    expect(requests).toHaveLength(2);
    for (const messages of requests) {
      const prompt = getCurrentSystemPrompt(messages);
      expect(prompt).toContain("<project>\nProject: Atlas\n</project>");
      expect(prompt.indexOf("Project: Atlas")).toBeLessThan(prompt.indexOf("You write."));
    }
    expect(seen.map((request) => request.session)).toEqual([
      { id, metadata: { project: "Atlas" } },
      { id, metadata: { project: "Atlas" } },
    ]);
    expect(seen.every((request) => request.signal instanceof AbortSignal)).toBe(true);

    // A change of the session's metadata reaches the next request.
    await session.configure({ metadata: { project: "Borealis" } });
    await session.submit({ text: "Again", requestId: "2" });
    await readUntil(session, untilRunEnds(2));
    expect(getCurrentSystemPrompt(requests.at(-1)!)).toContain("Project: Borealis");
  });

  it("takes any name of the form, agent's too, beside the agent's instructions", async () => {
    const { instance, script, requests } = start({
      extensions: () => [defineContext({ name: "agent", system: () => "Shared context" })],
    });
    script([answer("a")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "One", requestId: "1" });
    await readUntil(session, isRunEnd);
    const prompt = getCurrentSystemPrompt(requests[0]!);
    expect(prompt).toContain("<agent>\nShared context\n</agent>");
    expect(prompt).toContain("You write.");
  });

  it("leaves the section out for undefined or an empty text", async () => {
    let text: string | undefined = "";
    const { instance, script, requests } = start({
      extensions: () => [defineContext({ name: "maybe", system: () => text })],
    });
    script([answer("a"), answer("b")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "One", requestId: "1" });
    await readUntil(session, isRunEnd);
    text = undefined;
    await session.submit({ text: "Two", requestId: "2" });
    await readUntil(session, untilRunEnds(2));
    for (const messages of requests) expect(getCurrentSystemPrompt(messages)).not.toContain("<maybe>");
  });
});

describe("a context's input", () => {
  it("resolves once, before the input is admitted, and every later request reads it after the input's text", async () => {
    const seen: ContextInput[] = [];
    const memory = defineContext({
      name: "memory",
      input(input) {
        seen.push(input);
        return `Recalled for ${input.text}`;
      },
    });
    const { instance, script, requests } = start({ extensions: () => [memory] });
    script([call("look", {}, "l-1"), answer("done"), answer("next")]);
    const { id } = await instance.createSession({ metadata: { project: "Atlas" } });
    const session = instance.session(id);
    await session.submit({ text: "Find it", requestId: "1", metadata: { tab: "inbox" } });
    await readUntil(session, isRunEnd);
    await session.submit({ text: "And then", requestId: "2" });
    const items = await readUntil(session, untilRunEnds(2));

    expect(seen).toEqual([
      { session: { id, metadata: { project: "Atlas" } }, text: "Find it", metadata: { tab: "inbox" } },
      { session: { id, metadata: { project: "Atlas" } }, text: "And then" },
    ]);
    const first = "Find it|<memory>\nRecalled for Find it\n</memory>";
    expect(users(requests[0]!)).toEqual([first]);
    // The tool round's request reads it in the same place, and so does the next run's, without resolving it again.
    expect(users(requests[1]!)).toEqual([first]);
    expect(users(requests[2]!)).toEqual([first, "And then|<memory>\nRecalled for And then\n</memory>"]);
    // A client sees what was submitted, without the context.
    expect(userEvents(items)).toEqual(["Find it", "And then"]);
    expect((await instance.listSessions())[0]?.title).toBe("Find it");
  });

  it("is stored with the input, so a request after a restart reads the same and resolves nothing again", async () => {
    const place = memoryPlace();
    let resolved = 0;
    const memory = defineContext({
      name: "memory",
      input: () => `Recalled ${(resolved += 1)}`,
    });
    const before = start({ place, extensions: () => [memory] });
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    before.script([
      async () => {
        await held;
        return answer("late");
      },
    ]);
    const session = before.instance.session((await before.instance.createSession()).id);
    await session.submit({ text: "Go", requestId: "1" });
    await readUntil(session, (event) => event.type === "user");
    await before.runtime.close();
    release();

    const after = start({ place, extensions: () => [memory] });
    after.script([answer("done")]);
    const again = after.instance.session(session.id);
    await readUntil(again, isRunEnd);
    expect(resolved).toBe(1);
    expect(users(after.requests[0]!)).toEqual(["Go|<memory>\nRecalled 1\n</memory>"]);
  });

  it("rejects the submit when it throws, admitting nothing, and a retry of an admitted request resolves none", async () => {
    let failing = true;
    let calls = 0;
    const memory = defineContext({
      name: "memory",
      input() {
        calls += 1;
        if (failing) throw new Error("The memory store is down");
        return "Recalled";
      },
    });
    const { instance, script, requests } = start({ extensions: () => [memory] });
    script([answer("done")]);
    const session = instance.session((await instance.createSession()).id);
    await expect(session.submit({ text: "Go", requestId: "1" })).rejects.toThrow("The memory store is down");
    expect((await instance.listSessions())[0]?.title).toBeUndefined();

    failing = false;
    const first = await session.submit({ text: "Go", requestId: "1" });
    await readUntil(session, isRunEnd);
    failing = true;
    expect(await session.submit({ text: "Go", requestId: "1" })).toEqual(first);
    expect(calls).toBe(2);
    expect(users(requests[0]!)).toEqual(["Go|<memory>\nRecalled\n</memory>"]);
  });

  it("costs a submit no second lookup of its requestId when the session has a budget too", async () => {
    const lookups = async (budget: { maxTokens: number } | undefined) => {
      const { host, calls } = countingHost();
      const { instance, script } = start({
        host,
        extensions: () => [defineContext({ name: "plan", input: () => "Pro." })],
      });
      script([answer("Hi.")]);
      const { id } = await instance.createSession({ ...(budget !== undefined && { budget }) });
      calls.clear();
      await instance.session(id).submit({ text: "Hello", requestId: "1" });
      return calls.get("submissionByRequest");
    };
    expect(await lookups({ maxTokens: 1_000_000 })).toBe(await lookups(undefined));
  });

  it("follows a message's images and text, and takes the place of an empty text", async () => {
    const pixel = {
      mimeType: "image/png" as const,
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    };
    const memory = defineContext({ name: "memory", input: () => "Recalled" });
    const { instance, script, requests } = start({ extensions: () => [memory] });
    script([answer("a"), answer("b")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Look", images: [pixel], requestId: "1" });
    await readUntil(session, isRunEnd);
    await session.submit({ text: "", requestId: "2" });
    const items = await readUntil(session, untilRunEnds(2));
    const [first, second] = requests[1]!.filter((message) => message.role === "user");
    const block = { type: "text", text: "<memory>\nRecalled\n</memory>" };
    expect(first?.content).toEqual([{ type: "image", ...pixel }, { type: "text", text: "Look" }, block]);
    expect(second?.content).toEqual([block]);
    expect(items.flatMap((item) => (item.event.type === "user" ? [item.event] : []))).toMatchObject([
      { text: "Look", images: [pixel] },
      { text: "" },
    ]);
  });

  it("puts the submitted context first, then each extension's in the order extensionsFor lists them, leaving out what adds none", async () => {
    const { instance, script, requests } = start({
      extensions: () => [
        defineContext({ name: "first", input: () => "one" }),
        defineContext({ name: "empty", input: () => "" }),
        { extension: defineContext({ name: "raw", input: () => "x" }).extension, context: () => "plain" },
        defineContext({ name: "last", input: async () => "two" }),
      ],
    });
    script([answer("done")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Go", context: "submitted", requestId: "1" });
    await readUntil(session, isRunEnd);
    expect(users(requests[0]!)).toEqual(["Go|submitted|<first>\none\n</first>|plain|<last>\ntwo\n</last>"]);
  });

  it("refuses a context that returns something other than a string", async () => {
    const odd: AppExtension = {
      extension: defineContext({ name: "odd", system: () => undefined }).extension,
      // SAFETY: what a context written in JavaScript may return.
      context: (() => 42) as unknown as AppExtension["context"],
    };
    const { instance } = start({ extensions: () => [odd] });
    const session = instance.session((await instance.createSession()).id);
    await expect(session.submit({ text: "Go", requestId: "1" })).rejects.toThrow(/returned number, not a string/);
  });

  it("runs an app extension's own `context` as its method", async () => {
    const plan = {
      extension: defineExtension({ name: "plan" }),
      name: "pro",
      context() {
        return `The user is on ${this.name}.`;
      },
    };
    const { instance, script, requests } = start({ extensions: () => [plan] });
    script([answer("Hi.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.wait((await session.submit({ text: "Hello", requestId: "1" })).submissionId);
    expect(users(requests[0]!)).toEqual(["Hello|The user is on pro."]);
  });

  it("leaves the context out of a queued input, as the queue shows it", async () => {
    const memory = defineContext({ name: "memory", input: () => "Recalled" });
    const { instance, script } = start({ extensions: () => [memory] });
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    script([
      async () => {
        await held;
        return answer("first");
      },
      answer("second"),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Go", requestId: "1" });
    await readUntil(session, (event) => event.type === "user");
    await session.submit({ text: "Then this", requestId: "2" });
    const items = await readUntil(session, (event) => event.type === "queue" && event.items.length === 1);
    const queued = items.flatMap((item) => (item.event.type === "queue" ? item.event.items : []));
    expect(queued.map((input) => input.text)).toContain("Then this");
    expect(queued.every((input) => !input.text.includes("Recalled"))).toBe(true);
    release();
    await readUntil(session, untilRunEnds(2));
  });

  it("resolves a steer's context too, which the run reads after the steer", async () => {
    const memory = defineContext({ name: "memory", input: ({ text }) => `about ${text}` });
    const { instance, script, requests } = start({ extensions: () => [memory] });
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    script([
      async () => {
        await held;
        return call("look", {}, "l-1");
      },
      answer("done"),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Go", requestId: "1" });
    await readUntil(session, (event) => event.type === "user");
    await session.submit({ text: "Also this", requestId: "2", whenBusy: "steer" });
    release();
    const items = await readUntil(session, isRunEnd);
    expect(users(requests[1]!)).toEqual([
      "Go|<memory>\nabout Go\n</memory>",
      "Also this|<memory>\nabout Also this\n</memory>",
    ]);
    expect(userEvents(items)).toEqual(["Go", "Also this"]);
  });

  it("resolves the task a delegate hands a sub-agent its agents name, and not otherwise", async () => {
    for (const agents of [["writer", "researcher"], undefined]) {
      const seen: ContextInput[] = [];
      const memory = defineContext({
        name: "memory",
        ...(agents !== undefined && { agents }),
        input(input) {
          seen.push(input);
          return "Recalled";
        },
      });
      const { instance, script, requests } = start({ extensions: () => [memory] });
      script([call("research", { task: "Dig" }, "d-1"), answer("found"), answer("done")]);
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "Go", requestId: "1" });
      await readUntil(session, isRunEnd);
      const child = requests[1]!;
      if (agents === undefined) {
        expect(seen.map((input) => input.text)).toEqual(["Go"]);
        expect(users(child)).toEqual(["Dig"]);
      } else {
        expect(seen.map((input) => input.text)).toEqual(["Go", "Dig"]);
        expect(seen[1]!.session.metadata).toBeUndefined();
        expect(users(child)).toEqual(["Dig|<memory>\nRecalled\n</memory>"]);
      }
    }
  });

  it("resolves an ask's context, which the asked session reads after the ask", async () => {
    const replies: OutgoingReply[] = [];
    const memory = defineContext({ name: "memory", input: ({ text }) => `about ${text}` });
    const { instance, script, requests } = start({
      extensions: () => [memory],
      deliverReply: async (reply) => {
        replies.push(reply);
      },
    });
    script([answer("Yes")]);
    const session = instance.session((await instance.createSession()).id);
    const replyTo = {
      scope: { kind: "asker", name: "bob" },
      sessionId: "1",
      toolCallId: "ask-1",
      token: "t".repeat(32),
    };
    await session.submit({ text: "Is it?", requestId: "ask-1", replyTo });
    const items = await readUntil(session, isRunEnd);
    expect(users(requests[0]!)).toEqual(["Is it?|<memory>\nabout Is it?\n</memory>"]);
    expect(userEvents(items)).toEqual(["Is it?"]);
    await expect.poll(() => replies.map((reply) => reply.text)).toEqual(["Yes"]);
  });
});
