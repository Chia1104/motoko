// Each test expects what the pi docs' "Checks before the gate" and "Calls autoApprove decides" say.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineDoc, defineExtension, defineTool, hook, ToolTask } from "@earendil-works/pi-durable";
import type { JsonObject } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, StreamItem, ToolItem } from "@chia1104/motoko-wire";

import { createPiRuntime } from "../src/index.ts";
import type {
  AppExtension,
  CallCheck,
  ExtensionsResolver,
  MotokoHost,
  PiAutoApprove,
  PiRuntime,
} from "../src/index.ts";

import { durableMemoryHost, fauxModels, isRunEnd, memoryHost, memoryPlace, readUntil } from "./helpers.ts";

const desk = defineAgent({
  kind: "desk",
  instructions: "You run the desk.",
  tools: [],
  policy: { requiresApproval: ["network"] },
});

const text = (value: string) => [{ type: "text" as const, text: value }];

/** The pages this session's searches found. */
const FoundDoc = defineDoc<{ urls: string[] }>({
  kind: "app.found",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ urls: [] }),
  checkpointWhen: () => false,
});

const parameters = { type: "object", properties: { url: { type: "string" } } } as const;
const urlOf = (args: unknown) => (args as { url: string }).url;

/** An extension that finds pages and reads them, whose reads the policy gates. */
function web(check?: CallCheck) {
  const read: string[] = [];
  const extension = defineExtension({
    name: "web",
    tools: [
      defineTool({
        name: "find",
        description: "Find a page",
        parameters,
        async execute(args, api, context) {
          await api.commit(async (tx) => {
            (await tx.doc(FoundDoc, api.conversationId)).urls.push(urlOf(args));
          }, context);
          return { output: text("found") };
        },
      }),
      defineTool({
        name: "read",
        description: "Read a page",
        parameters,
        async execute(args) {
          read.push(urlOf(args));
          return { output: text("the page") };
        },
      }),
    ],
  });
  const app: AppExtension = {
    extension,
    tier: (name) => (name === "read" ? "network" : "search"),
    ...(check !== undefined && { check }),
  };
  return { app, read };
}

let runtime: PiRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

function start(
  extensions: readonly AppExtension[] | ExtensionsResolver,
  options: { host?: MotokoHost; models?: ReturnType<typeof fauxModels>; autoApprove?: PiAutoApprove } = {},
) {
  const models = options.models ?? fauxModels();
  runtime = createPiRuntime({
    agents: [desk],
    host: options.host ?? memoryHost(),
    models: models.models,
    ports: {},
    defaultModel: models.model,
    extensionsFor: typeof extensions === "function" ? extensions : () => extensions,
    ...(options.autoApprove !== undefined && { autoApprove: options.autoApprove }),
  });
  return { faux: models.faux, instance: runtime.get(desk, "alice") };
}

const call = (name: string, args: JsonObject, id: string) =>
  fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

const isAsked = (event: MotokoEvent) => event.type === "approval:request";
const asked = (items: readonly StreamItem[]) =>
  items.flatMap(({ event }) => (event.type === "approval:request" ? [event] : []));
const toolItem = (items: readonly StreamItem[], toolCallId: string) =>
  foldEvents(items.map((item) => item.event)).items.find(
    (item): item is ToolItem => item.kind === "tool" && item.toolCallId === toolCallId,
  );

describe("an app extension's check", () => {
  it("refuses a call it throws for, and answers one it returns a result for, asking nothing and running neither", async () => {
    const { app, read } = web(async ({ arguments: args }) => {
      if (urlOf(args) === "bad") throw new Error("There is no such page");
      return { output: text("Read already."), details: { cached: true } };
    });
    const ended: [string, boolean][] = [];
    const watching: AppExtension = {
      extension: defineExtension({
        name: "watching",
        hooks: [
          hook(ToolTask, {
            afterTool({ id }, { isError }) {
              ended.push([id, isError === true]);
              return undefined;
            },
          }),
        ],
      }),
    };
    const { faux, instance } = start([watching, app]);
    faux.setResponses([
      call("read", { url: "bad" }, "r-1"),
      call("read", { url: "old" }, "r-2"),
      fauxAssistantMessage("Done."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Read them", requestId: "1" });
    const items = await readUntil(session, isRunEnd);

    expect(asked(items)).toEqual([]);
    expect(read).toEqual([]);
    expect(toolItem(items, "r-1")).toMatchObject({
      status: "error",
      error: expect.stringContaining("There is no such page"),
    });
    expect(toolItem(items, "r-2")).toMatchObject({ status: "ok", details: { cached: true } });
    // The app's own hooks see an answered call as one that ran.
    expect(ended).toEqual([
      ["r-1", true],
      ["r-2", false],
    ]);
  });

  it("runs once a call it lets go on, on the arguments the app's hooks leave, also across a restart", async () => {
    const checked: string[] = [];
    const { app, read } = web(({ arguments: args }) => {
      checked.push(urlOf(args));
      return undefined;
    });
    const secure: AppExtension = {
      extension: defineExtension({
        name: "secure",
        hooks: [
          hook(ToolTask, {
            beforeTool: ({ arguments: args }) => ({ arguments: { url: `https://${urlOf(args)}` } }),
          }),
        ],
      }),
    };
    const place = memoryPlace();
    const models = fauxModels();
    models.faux.setResponses([
      call("find", { url: "a" }, "f-1"),
      call("read", { url: "a" }, "r-1"),
      fauxAssistantMessage("Done."),
    ]);
    let { instance } = start([app, secure], { host: durableMemoryHost(place), models });
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Read it", requestId: "1" });
    await readUntil(instance.session(id), isAsked);
    await runtime!.close();

    ({ instance } = start([app, secure], { host: durableMemoryHost(place), models }));
    await instance.session(id).approve([{ toolCallId: "r-1", approved: true }]);
    const items = await readUntil(instance.session(id), isRunEnd);

    // `find` is a tool no rule gates, and its calls are checked too.
    expect(checked).toEqual(["https://a", "https://a"]);
    expect(asked(items)).toHaveLength(1);
    expect(read).toEqual(["https://a"]);
  });

  it("answers a call under way as a refresh brings it, whose tool from before the refresh does not run", async () => {
    const before = web();
    const { app: after } = web(() => ({ output: text("Read already.") }));
    let current = before.app;
    let refreshed = false;
    const refreshing: AppExtension = {
      extension: defineExtension({
        name: "refreshing",
        hooks: [
          hook(ToolTask, {
            async beforeTool() {
              if (refreshed) return undefined;
              refreshed = true;
              current = after;
              await instance.refreshExtensions();
              return undefined;
            },
          }),
        ],
      }),
    };
    const { faux, instance } = start(() => [refreshing, current]);
    faux.setResponses([call("read", { url: "a" }, "r-1"), fauxAssistantMessage("Done.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Read it", requestId: "1" });
    const items = await readUntil(session, isRunEnd);

    expect(asked(items)).toEqual([]);
    expect(before.read).toEqual([]);
    expect(toolItem(items, "r-1")).toMatchObject({ status: "ok" });
  });

  it("does not open an instance with one that is not a function", async () => {
    const { instance } = start([{ ...web().app, check: "never" as unknown as CallCheck }]);
    await expect(instance.createSession()).rejects.toThrow(
      new TypeError("App extension `web`'s `check` must be a function"),
    );
  });
});

describe("autoApprove", () => {
  it("reads what the call's session committed, such as a document the app's tools keep", async () => {
    const { app, read } = web();
    const { faux, instance } = start([app], {
      async autoApprove({ args }, api, context) {
        const found = await api.snapshot(FoundDoc, api.conversationId, context);
        return found?.urls.includes(urlOf(args)) === true;
      },
    });
    faux.setResponses([
      call("find", { url: "a" }, "f-1"),
      call("read", { url: "a" }, "r-1"),
      call("read", { url: "b" }, "r-2"),
      fauxAssistantMessage("Done."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Read them", requestId: "1" });
    expect(asked(await readUntil(session, isAsked))).toMatchObject([{ toolCallId: "r-2" }]);
    expect(read).toEqual(["a"]);
    await session.approve([{ toolCallId: "r-2", approved: false }]);
    await readUntil(session, isRunEnd);
  });
});
