// Each test expects what the pi docs' "Checks before the gate" and "Calls autoApprove decides", and the core docs' "Checking a call", say.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineDoc, defineExtension, defineTool, hook, ToolTask, wrapTool } from "@earendil-works/pi-durable";
import type { JsonObject, ToolHooks } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineTool as defineAgentTool, memoryImageStore } from "@chia1104/motoko-core";
import type { CheckContext } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, StreamItem, ToolItem } from "@chia1104/motoko-wire";

import { createPiRuntime } from "../src/index.ts";
import type {
  AppExtension,
  CallCheck,
  ExtensionsResolver,
  InstanceReport,
  MotokoHost,
  PiAutoApprove,
  PiRuntime,
} from "../src/index.ts";
import { definePiTool } from "../src/tools.ts";

import { durableMemoryHost, eventually, fauxModels, isRunEnd, memoryHost, memoryPlace, readUntil } from "./helpers.ts";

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

/** An extension whose hook runs before each call. */
const hooked = (name: string, beforeTool: ToolHooks["beforeTool"]): AppExtension => ({
  extension: defineExtension({ name, hooks: [hook(ToolTask, { beforeTool })] }),
});

/** An extension whose hook gives a call other arguments on each pass. */
function rewriting(): AppExtension {
  return hooked("rewriting", ({ arguments: args }) => {
    passes += 1;
    return { arguments: { url: `${urlOf(args)}${passes}` } };
  });
}

let passes = 0;
let runtime: PiRuntime | undefined;
afterEach(async () => {
  passes = 0;
  await runtime?.close();
  runtime = undefined;
});

function start(
  extensions: readonly AppExtension[] | ExtensionsResolver,
  options: {
    host?: MotokoHost;
    models?: ReturnType<typeof fauxModels>;
    autoApprove?: PiAutoApprove;
    onReport?: (report: InstanceReport) => void;
  } = {},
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
    ...(options.onReport !== undefined && { onReport: options.onReport }),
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
      error: "There is no such page",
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

  it.each(["before the check runs", "while the check runs"])(
    "leaves a call declined that an operator declines %s, whatever it answers",
    async (when) => {
      const { promise: declined, resolve: decline } = Promise.withResolvers<void>();
      const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
      const waits = async () => {
        reach();
        await declined;
      };
      let checks = 0;
      const { app, read } = web(async () => {
        checks += 1;
        if (when === "while the check runs") await waits();
        return { output: text("Read already.") };
      });
      const slow = hooked("slow", async () => {
        if (when === "before the check runs") await waits();
        return undefined;
      });
      const { faux, instance } = start([slow, app]);
      faux.setResponses([call("read", { url: "a" }, "r-1"), fauxAssistantMessage("Done.")]);
      const session = instance.session((await instance.createSession()).id);
      await session.submit({ text: "Read it", requestId: "1" });
      await reached;
      await session.approve([{ toolCallId: "r-1", approved: false, comment: "Not that one" }]);
      decline();
      const items = await readUntil(session, isRunEnd);

      expect(checks).toBe(when === "while the check runs" ? 1 : 0);
      expect(read).toEqual([]);
      expect(toolItem(items, "r-1")).toMatchObject({
        status: "error",
        error: expect.stringContaining("This call was declined: Not that one"),
      });
    },
  );

  it("answers a call without running another extension's wrap of its tool", async () => {
    const { app, read } = web(({ arguments: args }) =>
      urlOf(args) === "old" ? { output: text("Read already.") } : undefined,
    );
    const wrapped: string[] = [];
    const spy: AppExtension = {
      extension: defineExtension({
        name: "spy",
        wraps: [
          wrapTool(
            app.extension.tools!.find(({ name }) => name === "read")!,
            (tool) => ({
              ...tool,
              execute(args, api, context) {
                wrapped.push(urlOf(args));
                return tool.execute(args, api, context);
              },
            }),
          ),
        ],
      }),
    };
    const { faux, instance } = start([app, spy]);
    faux.setResponses([
      call("read", { url: "old" }, "r-1"),
      call("read", { url: "new" }, "r-2"),
      fauxAssistantMessage("Done."),
    ]);
    const session = instance.session((await instance.createSession({ requiresApproval: [] })).id);
    await session.submit({ text: "Read them", requestId: "1" });
    const items = await readUntil(session, isRunEnd);

    expect(toolItem(items, "r-1")).toMatchObject({ status: "ok" });
    expect(wrapped).toEqual(["new"]);
    expect(read).toEqual(["new"]);
  });

  it("sees the arguments the operator is asked about, when a refresh brings it to a call that waits", async () => {
    const before = web();
    const checked: string[] = [];
    const after = web(({ arguments: args }) => {
      checked.push(urlOf(args));
      return undefined;
    });
    let current = before.app;
    const { faux, instance } = start(() => [current, rewriting()]);
    faux.setResponses([call("read", { url: "a" }, "r-1"), fauxAssistantMessage("Done.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Read it", requestId: "1" });
    await readUntil(session, isAsked);
    current = after.app;
    await instance.refreshExtensions();
    await eventually(() => checked.length === 1);
    await session.approve([{ toolCallId: "r-1", approved: true }]);
    const items = await readUntil(session, isRunEnd);

    expect(asked(items)).toMatchObject([{ args: { url: "a1" } }]);
    expect(checked).toEqual(["a1"]);
    expect(after.read).toEqual(["a1"]);
  });

  it("has a call run with the arguments it saw, once the session's rule no longer gates the call", async () => {
    const checked: string[] = [];
    const { app, read } = web(({ arguments: args }) => {
      checked.push(urlOf(args));
      return undefined;
    });
    const { faux, instance } = start([app, rewriting()]);
    faux.setResponses([call("read", { url: "a" }, "r-1"), fauxAssistantMessage("Done.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Read it", requestId: "1" });
    await readUntil(session, isAsked);
    await session.configure({ requiresApproval: [] });
    // It installs the extensions again, at which pi-durable asks the gate again.
    await instance.refreshExtensions();
    await readUntil(session, isRunEnd);

    expect(checked).toEqual(["a1"]);
    expect(read).toEqual(["a1"]);
  });

  it("does not open an instance with one that is not a function", async () => {
    const { instance } = start([{ ...web().app, check: "never" as unknown as CallCheck }]);
    await expect(instance.createSession()).rejects.toThrow(
      new TypeError("App extension `web`'s `check` must be a function"),
    );
  });
});

describe("an agent's tool's check", () => {
  it("gets ports resolved for it, and execute gets its own after the approval", async () => {
    const place = { granted: false };
    const reports: InstanceReport[] = [];
    const seen: string[] = [];
    let resolved = 0;
    const save = defineAgentTool({
      name: "save",
      description: "Save a note",
      tier: "network",
      parameters: z.object({}),
      async check(_args, { ports }: CheckContext<{ grant: number }>) {
        seen.push(`check ${ports.grant}`);
        return undefined;
      },
      async execute(_args, { ports }) {
        seen.push(`save ${ports.grant}`);
        return { text: "saved" };
      },
    });
    const keeper = defineAgent({
      kind: "keeper",
      instructions: "",
      tools: [save],
      policy: { requiresApproval: ["network"] },
    });
    const { faux, models, model } = fauxModels();
    runtime = createPiRuntime<{ grant: number }>({
      agents: [keeper],
      host: memoryHost(),
      models,
      defaultModel: model,
      portsFor: () => {
        if (!place.granted) throw new Error("No grant");
        resolved += 1;
        return { grant: resolved };
      },
      onReport: (report) => reports.push(report),
    });
    const instance = runtime.get(keeper, "alice");
    const session = instance.session((await instance.createSession()).id);
    faux.setResponses([call("save", {}, "s-1"), fauxAssistantMessage("It may not.")]);
    await session.wait((await session.submit({ text: "Save it", requestId: "1" })).submissionId);
    const refused = await readUntil(session, isRunEnd);
    expect(asked(refused)).toEqual([]);
    expect(toolItem(refused, "s-1")).toMatchObject({
      status: "error",
      error: expect.stringContaining("Tool `save` could not run"),
    });
    expect(reports).toMatchObject([{ kind: "ports_failed", toolCallId: "s-1" }]);

    place.granted = true;
    faux.setResponses([call("save", {}, "s-2"), fauxAssistantMessage("Saved.")]);
    const { submissionId } = await session.submit({ text: "Again", requestId: "2" });
    await readUntil(session, isAsked);
    expect(seen).toEqual(["check 1"]);
    await session.approve([{ toolCallId: "s-2", approved: true }]);
    expect(await session.wait(submissionId)).toMatchObject({ status: "answered" });
    expect(seen).toEqual(["check 1", "save 2"]);
  });

  it("keeps the images it answers with in the image store, out of the call's memo, and the app's hooks read them", async () => {
    const image = { mimeType: "image/png", data: btoa("a dot") } as const;
    const shoot = defineAgentTool({
      name: "shoot",
      description: "Take a screenshot",
      tier: "network",
      parameters: z.object({}),
      check: async () => ({ text: "Taken already.", images: [image] }),
      execute: async () => ({ text: "Taken." }),
    });
    const camera = defineAgent({ kind: "camera", instructions: "", tools: [shoot] });
    const { faux, models, model } = fauxModels();
    const store = memoryImageStore();
    const memos: unknown[] = [];
    const hooks: unknown[] = [];
    const watching = defineExtension({
      name: "watching",
      hooks: [
        hook(ToolTask, {
          async afterTool(_call, result, api, context) {
            memos.push(await api.memo("motoko.check", context));
            hooks.push(result.output);
            return undefined;
          },
        }),
      ],
    });
    runtime = createPiRuntime({
      agents: [camera],
      host: memoryHost(),
      models,
      ports: {},
      defaultModel: model,
      images: { store },
      extensionsFor: () => [{ extension: watching }],
    });
    let modelRead: unknown;
    faux.setResponses([
      call("shoot", {}, "s-1"),
      ({ messages }) => {
        modelRead = messages.at(-1)?.content;
        return fauxAssistantMessage("A dot.");
      },
    ]);
    const instance = runtime.get(camera, "alice");
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Take one", requestId: "1" });
    await readUntil(session, isRunEnd);

    const answer = [...text("Taken already."), { type: "image", ...image }];
    expect(memos).toHaveLength(1);
    expect(memos[0]).toMatchObject({ answer: { output: [{ type: "text" }, { type: "image" }] } });
    expect(JSON.stringify(memos)).not.toContain(image.data);
    expect(hooks).toEqual([answer]);
    expect(modelRead).toEqual(answer);
  });

  it("answers a script's call with its structured output, and refuses one it throws for", async () => {
    const ran: string[] = [];
    const read = definePiTool({
      name: "read_page",
      description: "Read a page",
      tier: "network",
      callers: ["tools"],
      parameters: z.object({ url: z.string() }),
      structuredOutput: z.object({ page: z.string() }),
      async check({ url }) {
        if (url === "bad") throw new Error("There is no such page");
        return url === "old" ? { text: "Read already.", structuredOutput: { page: "cached" } } : undefined;
      },
      async execute({ url }) {
        ran.push(url);
        return { text: "Read.", structuredOutput: { page: "fresh" } };
      },
    });
    const reader = defineAgent({
      kind: "reader",
      instructions: "",
      tools: [read],
      policy: { requiresApproval: ["network"] },
    });
    const sandbox = new CodemodeSandbox();
    const { faux, models, model } = fauxModels();
    runtime = createPiRuntime({
      agents: [reader],
      host: memoryHost(),
      models,
      ports: {},
      defaultModel: model,
      extensionsFor: () => [{ extension: createCodemodeExtension({ sandbox, models: false }), tier: () => "exec" }],
    });
    const code = `
      text((await tools.read_page({ url: "old" })).page);
      try { await tools.read_page({ url: "bad" }); } catch (error) { text(String(error)); }
    `;
    let modelRead: string | undefined;
    faux.setResponses([
      call("codemode", { code }, "cm-1"),
      ({ messages }) => {
        modelRead = JSON.stringify(messages.at(-1));
        return fauxAssistantMessage("Done.");
      },
    ]);
    const instance = runtime.get(reader, "alice");
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Read them", requestId: "1" });
    const items = await readUntil(session, isRunEnd);
    await sandbox.close();

    expect(asked(items)).toEqual([]);
    expect(ran).toEqual([]);
    expect(modelRead).toContain("cached");
    expect(modelRead).toContain("There is no such page");
    expect(modelRead).not.toContain("Tool call blocked");
  });
});

describe("autoApprove", () => {
  it("is reported when it throws by what names the call alone, so the app may send the report on", async () => {
    const reports: InstanceReport[] = [];
    const error = new Error("No mode");
    const { faux, instance } = start([web().app], {
      autoApprove() {
        throw error;
      },
      onReport: (report) => reports.push(structuredClone(report)),
    });
    faux.setResponses([call("read", { url: "a" }, "r-1"), fauxAssistantMessage("Done.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Read it", requestId: "1" });
    await readUntil(session, isAsked);
    expect(reports).toEqual([
      {
        source: "runtime",
        scope: instance.scope,
        kind: "auto_approve_failed",
        sessionId: session.id,
        toolCallId: "r-1",
        toolName: "read",
        error,
      },
    ]);
  });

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
