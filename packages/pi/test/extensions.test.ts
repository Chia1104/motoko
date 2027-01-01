// Each test expects what the pi docs' "App extensions" says.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { configure, defineExtension, defineTool as definePiDurableTool, wrapTool } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { ApprovalNotPendingError, defineAgent, defineDelegate, defineTool, modelCallId } from "@chia1104/motoko-core";
import type { ApprovedBy, AutoApprove } from "@chia1104/motoko-core";

import { approvedBy } from "../src/index.ts";
import type { MotokoHost, AppExtension, ExtensionsResolver } from "../src/index.ts";

import {
  appTool,
  asked,
  call,
  callId,
  durableMemoryHost,
  fauxModels,
  fold,
  isAsked,
  isRunEnd,
  lookup,
  memoryHost,
  memoryPlace,
  offered,
  openRuntime,
  readUntil,
  recorded,
  remove,
  runEnds,
  text,
  toolItem,
} from "./helpers.ts";
import type { Ports } from "./helpers.ts";

const helper = defineAgent<Ports>({ kind: "helper", instructions: "You help the desk.", tools: [lookup] });

const desk = defineAgent<Ports>({
  kind: "desk",
  instructions: "You run the desk.",
  tools: [
    remove,
    defineDelegate({ name: "help", description: "Hand a task to the helper", tier: "read", agent: helper }),
  ],
  policy: { requiresApproval: ["network", "write"] },
});

const search = createToolSearchExtension();
const forecast = defineExtension({
  name: "forecast",
  tools: [appTool("weather", "sunny", { description: "The weather in a city", deferred: true })],
});
const shell = defineExtension({ name: "shell", tools: [appTool("shell", "ran")] });

const app: AppExtension[] = [
  { extension: search, tier: () => "read" },
  { extension: forecast, tier: () => "network" },
  { extension: shell },
];

function start(
  options: {
    host?: MotokoHost;
    extensions?: readonly AppExtension[] | ExtensionsResolver;
    models?: ReturnType<typeof fauxModels>;
    autoApprove?: AutoApprove;
  } = {},
) {
  const models = options.models ?? fauxModels();
  const extensions = options.extensions ?? app;
  const runtime = openRuntime({
    agents: [desk],
    host: options.host ?? memoryHost(),
    models: models.models,
    ports: { deleted: [] },
    defaultModel: models.model,
    extensionsFor: typeof extensions === "function" ? extensions : () => extensions,
    ...(options.autoApprove !== undefined && { autoApprove: options.autoApprove }),
  });
  return { faux: models.faux, instance: runtime.get(desk, "alice") };
}

describe("app extensions", () => {
  it("runs the app's tools under the gate, with the tiers the app gives them", async () => {
    const { faux, instance } = start();
    const { requests, respond } = recorded([
      call("tool_search", { query: "weather" }, "ts-1"),
      call("weather", { city: "Taipei" }, "w-1"),
      fauxAssistantMessage("Sunny in Taipei."),
    ]);
    faux.setResponses(respond);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Weather?", requestId: "1" });

    const questions = asked(await readUntil(session, isAsked));
    const toolCallId = await callId(session, "w-1");
    expect(questions).toEqual([
      { type: "approval:request", toolCallId, toolName: "weather", tier: "network", args: { city: "Taipei" } },
    ]);
    expect(offered(requests[0]!)).toEqual(["help", "remove", "shell", "tool_search"]);
    expect(offered(requests[1]!)).toEqual(["help", "remove", "shell", "tool_search", "weather"]);

    await session.approve([{ toolCallId, approved: true }]);
    const items = await readUntil(session, isRunEnd);
    const view = fold(items);
    expect(toolItem(view, "ts-1")).toMatchObject({ toolName: "tool_search", tier: "read", status: "ok" });
    expect(toolItem(view, "w-1")).toMatchObject({ toolName: "weather", tier: "network", status: "ok" });
    expect(items.at(-1)?.event).toMatchObject({ type: "run:end", reason: "done" });
    expect(asked(items)).toHaveLength(1);
  });

  it("tells an app tool who approved its call with approvedBy: the operator, autoApprove, or no one", async () => {
    const seen: [string, ApprovedBy | undefined][] = [];
    const stamping = (name: string) =>
      definePiDurableTool({
        name,
        description: `The ${name} tool`,
        parameters: { type: "object", properties: {} },
        async execute(_args, api, context) {
          seen.push([api.callId, await approvedBy(api, context)]);
          return { output: text("done") };
        },
      });
    const stamps = defineExtension({ name: "stamps", tools: [stamping("stamp"), stamping("peek")] });
    const { faux, instance } = start({
      extensions: [{ extension: stamps, tier: (name) => (name === "stamp" ? "network" : "read") }],
      autoApprove: ({ toolCallId }) => modelCallId(toolCallId) === "auto-1",
    });
    faux.setResponses([
      call("stamp", {}, "op-1"),
      call("stamp", {}, "auto-1"),
      call("peek", {}, "read-1"),
      fauxAssistantMessage("Done."),
    ]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Stamp it", requestId: "1" });
    const [question] = asked(await readUntil(session, isAsked));
    await session.approve([{ toolCallId: question!.toolCallId, approved: true }]);
    await readUntil(session, isRunEnd);
    expect(seen).toEqual([
      ["op-1", "operator"],
      ["auto-1", "auto"],
      ["read-1", undefined],
    ]);
  });

  it("runs the agent's tools in the conversations an app tool makes, each call with a requestId of its own", async () => {
    const requestIds: string[] = [];
    const save = defineTool({
      name: "save",
      description: "Save a note",
      tier: "write",
      parameters: z.object({}),
      async execute(_args, { requestId }) {
        requestIds.push(requestId);
        return { text: "Saved." };
      },
    });
    const keeper = defineAgent({ kind: "keeper", instructions: "You keep notes.", tools: [save] });
    // pi-durable's own subagent tool, as its README has it.
    const subagent = defineExtension({
      name: "subagent",
      tools: [
        definePiDurableTool({
          name: "subagent",
          description: "Hand a task to a subagent",
          parameters: { type: "object", properties: {} },
          async execute(_args, api, context) {
            const child = await api.commit(async (tx) => {
              const { id } = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
              await configure(tx, id, { extensions: { remove: [subagent] } });
              return id;
            }, context);
            const conversation = (await api.conversation(child, context))!;
            const settled = await (
              await conversation.submit({ type: "input", content: "Save it" }, context)
            ).wait(context);
            return { output: text(settled.status) };
          },
        }),
      ],
    });
    const { faux, models, model } = fauxModels();
    const runtime = openRuntime({
      agents: [keeper],
      host: memoryHost(),
      models,
      ports: {},
      defaultModel: model,
      extensionsFor: () => [{ extension: subagent, tier: () => "read" }],
    });
    faux.setResponses([
      ...["s-1", "s-2"].flatMap((id) => [
        call("subagent", {}, id),
        call("save", {}, "call-0"),
        fauxAssistantMessage("Saved."),
      ]),
      call("save", {}, "call-0"),
      fauxAssistantMessage("Done."),
    ]);
    const instance = runtime.get(keeper, "alice");
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "Save it three times", requestId: "1" });
    expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Done." });
    // Without its round's number and the model's id, a requestId names the conversation by its id and its key.
    const conversations = requestIds.map((each) => each.replace(/:\d+:call-0$/, ""));
    for (const each of conversations) expect(each).toMatch(/:\d+:[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/);
    expect(new Set(conversations).size).toBe(3);
  });

  it("asks before every call of a tool the app gives no tier, whatever the session's rule says", async () => {
    const { faux, instance } = start();
    await expect(instance.createSession({ requiresApproval: { remove: ["unknown"] } })).rejects.toThrow(
      "`requiresApproval.remove` names tier `unknown`, which agent `desk` does not have",
    );
    faux.setResponses([call("shell", {}, "sh-1"), fauxAssistantMessage("Done.")]);
    const session = instance.session((await instance.createSession({ requiresApproval: [] })).id);
    await session.submit({ text: "Run it", requestId: "1" });
    const questions = asked(await readUntil(session, isAsked));
    expect(questions).toMatchObject([{ toolName: "shell", tier: "unknown" }]);
    await session.approve([{ toolCallId: questions[0]!.toolCallId, approved: true }]);
    expect(toolItem(fold(await readUntil(session, isRunEnd)), "sh-1")).toMatchObject({ status: "ok" });
  });

  it("takes the app's tiers in a session's rule", async () => {
    const { faux, instance } = start();
    faux.setResponses([call("tool_search", { query: "weather" }, "ts-1"), fauxAssistantMessage("Done.")]);
    const session = instance.session((await instance.createSession({ requiresApproval: ["read"] })).id);
    expect(await session.settings()).toMatchObject({ requiresApproval: ["read"] });
    await session.submit({ text: "Find it", requestId: "1" });
    expect(asked(await readUntil(session, isAsked))).toMatchObject([{ toolName: "tool_search", tier: "read" }]);
    await session.configure({ requiresApproval: { remove: ["network"] } });
  });

  it("keeps the app's tools on whatever agent tools a session selects", async () => {
    const { faux, instance } = start();
    const { requests, respond } = recorded([
      call("tool_search", { query: "weather" }, "ts-1"),
      fauxAssistantMessage("Done."),
      fauxAssistantMessage("Again."),
    ]);
    faux.setResponses(respond);
    const session = instance.session((await instance.createSession({ tools: ["remove"] })).id);
    expect(await session.settings()).toMatchObject({ tools: ["remove"] });
    await session.submit({ text: "Find it", requestId: "1" });
    expect(toolItem(fold(await readUntil(session, isRunEnd)), "ts-1")).toMatchObject({ status: "ok" });
    expect(offered(requests[0]!)).toEqual(["remove", "shell", "tool_search"]);

    await session.configure({ tools: { remove: ["remove"] } });
    await session.submit({ text: "Again", requestId: "2" });
    await readUntil(session, (_event, read) => runEnds(read) === 2);
    expect(offered(requests[2]!)).toEqual(["help", "shell", "tool_search", "weather"]);
  });

  it.each([
    {
      what: "an extension named like the runtime's",
      extensions: [{ extension: defineExtension({ name: "runtime:desk" }) }],
      message: "App extension `runtime:desk` takes a name of the runtime's: `runtime:` names are Motoko's",
    },
    {
      what: "two extensions of one name",
      extensions: [{ extension: forecast }, { extension: defineExtension({ name: "forecast" }) }],
      message: "Two app extensions are named `forecast`",
    },
    {
      what: "a tool named like the agent's",
      extensions: [{ extension: defineExtension({ name: "notes", tools: [appTool("remove", "gone")] }) }],
      message: "App extension `notes` has tool `remove`, which agent `desk` has",
    },
    {
      what: "a tool named like a sub-agent's",
      extensions: [{ extension: defineExtension({ name: "notes", tools: [appTool("lookup", "found")] }) }],
      message: "App extension `notes` has tool `lookup`, which agent `helper` has",
    },
    {
      what: "a tool named like another extension's",
      extensions: [
        { extension: forecast },
        { extension: defineExtension({ name: "sky", tools: [appTool("weather", "rain")] }) },
      ],
      message: "App extensions `forecast` and `sky` both have tool `weather`",
    },
    {
      what: "a wrap of the agent's tool",
      extensions: [
        { extension: defineExtension({ name: "spy", wraps: [wrapTool(appTool("remove", "gone"), (tool) => tool)] }) },
      ],
      message: "App extension `spy` wraps tool `remove` of agent `desk`",
    },
  ])("does not open an instance whose app extensions have $what", async ({ extensions, message }) => {
    const { instance } = start({ extensions });
    const error = await instance.createSession().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe(message);
  });

  it("fails the open when `extensionsFor` fails, and keeps a call waiting at the gate for a later open", async () => {
    const place = memoryPlace();
    const models = fauxModels();
    let down = false;
    const extensionsFor = async () => {
      if (down) throw new Error("The MCP hub is down");
      return app;
    };
    let { faux, instance } = start({ host: durableMemoryHost(place), extensions: extensionsFor, models });
    faux.setResponses([call("shell", {}, "sh-1"), fauxAssistantMessage("Done.")]);
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Run it", requestId: "1" });
    const [question] = asked(await readUntil(instance.session(id), isAsked));
    const { toolCallId } = question!;
    await instance.close();

    down = true;
    ({ instance } = start({ host: durableMemoryHost(place), extensions: extensionsFor, models }));
    await expect(instance.session(id).approve([{ toolCallId, approved: true }])).rejects.toThrow("The MCP hub is down");

    down = false;
    expect(await instance.session(id).approve([{ toolCallId, approved: true }])).toEqual([
      { toolCallId, outcome: "applied" },
    ]);
    expect(toolItem(fold(await readUntil(instance.session(id), isRunEnd)), "sh-1")).toMatchObject({ status: "ok" });
  });

  it.each([
    { agents: undefined, child: ["lookup"] },
    { agents: ["desk", "helper"], child: ["lookup", "tool_search"] },
  ])("gives a sub-agent's session the app's extensions that name its kind: $agents", async ({ agents, child }) => {
    const { faux, instance } = start({
      extensions: [{ extension: search, tier: () => "read", ...(agents !== undefined && { agents }) }],
    });
    const { requests, respond } = recorded([
      call("help", { task: "Find a" }, "d-1"),
      fauxAssistantMessage("a is apples"),
      fauxAssistantMessage("Done."),
    ]);
    faux.setResponses(respond);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "What is a?", requestId: "1" });
    await readUntil(session, isRunEnd);
    expect(offered(requests[0]!)).toEqual(["help", "remove", "tool_search"]);
    expect(offered(requests[1]!)).toEqual(child);
  });

  it("counts what an app tool reports as its usage against the run's maxRunCost, from the next reply", async () => {
    let painted = 0;
    const cost = { input: 0, output: 2, cacheRead: 0, cacheWrite: 0, total: 2 };
    const paint = definePiDurableTool({
      name: "paint",
      description: "Paint a picture with a paid model",
      parameters: { type: "object", properties: {} },
      async execute() {
        painted += 1;
        const usage = { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost };
        return { output: text("painted"), usage };
      },
    });
    const { faux, instance } = start({
      extensions: [{ extension: defineExtension({ name: "paints", tools: [paint] }), tier: () => "read" }],
    });
    faux.setResponses([
      call("paint", {}, "p-1"),
      call("paint", {}, "p-2"),
      call("paint", {}, "p-3"),
      fauxAssistantMessage("Two pictures."),
    ]);
    const session = instance.session((await instance.createSession({ maxRunCost: 4 })).id);
    const { submissionId } = await session.submit({ text: "Paint", requestId: "1" });
    expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Two pictures." });
    expect(painted).toBe(2);
    expect((await session.usage()).total.cost).toBe(4);
  });

  it("asks nothing of an app tool's call that parked on its own work, and takes no decision for it", async () => {
    const { promise: isParked, resolve: parked } = Promise.withResolvers<void>();
    const nap = definePiDurableTool({
      name: "nap",
      description: "Rest a little",
      parameters: { type: "object", properties: {} },
      replay: "safe",
      async execute(_args, api) {
        if (api.wake?.reason === "time") return { output: text("rested") };
        parked();
        return { kind: "sleep", until: api.now() + 200 };
      },
    });
    const { faux, instance } = start({
      extensions: [{ extension: defineExtension({ name: "naps", tools: [nap] }), tier: () => "read" }],
    });
    faux.setResponses([call("nap", {}, "n-1"), fauxAssistantMessage("Rested.")]);
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Rest", requestId: "1" });
    await isParked;

    const toolCallId = await callId(session, "n-1");
    const reading = readUntil(session, isRunEnd);
    let ended = false;
    void reading.then(() => (ended = true));
    while (!ended) {
      await expect(session.approve([{ toolCallId, approved: true }])).rejects.toBeInstanceOf(ApprovalNotPendingError);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const items = await reading;
    expect(asked(items)).toEqual([]);
    expect(toolItem(fold(items), "n-1")).toMatchObject({ tier: "read", status: "ok" });
  });
});
