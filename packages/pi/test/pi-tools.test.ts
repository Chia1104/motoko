// Each test expects what the pi docs' "Tools for pi" says.

import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { afterAll, describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as z from "zod";

import { defineAgent, defineDeferredTool, defineDelegate, defineTool } from "@chia1104/motoko-core";
import type { AgentDefinition, JsonValue } from "@chia1104/motoko-core";

import { createPiRuntime } from "../src/index.ts";
import type { AppExtension, InstanceReport, PiRuntime } from "../src/index.ts";
import { definePiTool } from "../src/tools.ts";
import type { PiToolDefinition, PiToolSpec } from "../src/tools.ts";

import {
  call,
  callId,
  durableMemoryHost,
  fauxModels,
  memoryHost,
  memoryPlace,
  offered,
  openRuntime,
  recorded,
} from "./helpers.ts";

const sandbox = new CodemodeSandbox();
afterAll(async () => {
  await sandbox.close();
});

let runtime: PiRuntime;

async function answer(
  agent: AgentDefinition,
  extensions: AppExtension[],
  steps: readonly FauxResponseStep[],
  onReport: (report: InstanceReport) => void = () => undefined,
) {
  const { faux, models, model } = fauxModels();
  const { requests, respond } = recorded(steps);
  faux.setResponses(respond);
  runtime = openRuntime({
    agents: [agent],
    host: memoryHost(),
    models,
    ports: {},
    defaultModel: model,
    extensionsFor: () => extensions,
    onReport,
  });
  const instance = runtime.get(agent, "alice");
  const session = instance.session((await instance.createSession()).id);
  const { submissionId } = await session.submit({ text: "Go", requestId: "m1" });
  return { outcome: await session.wait(submissionId), requests };
}

const codemode: AppExtension = { extension: createCodemodeExtension({ sandbox, models: false }), tier: () => "exec" };
const lastText = (messages: readonly Message[]) => JSON.stringify(messages.at(-1));

const countNotes = definePiTool({
  name: "count_notes",
  description: "Count the notes.",
  tier: "read",
  callers: ["tools"],
  parameters: z.object({}),
  structuredOutput: z.object({ notes: z.number() }),
  async execute() {
    return { text: "There are 3 notes.", structuredOutput: { notes: 3 } };
  },
});

describe("Tools for pi", () => {
  it("offers a lazy tool to the model only once tool_search loads it", async () => {
    const ran: string[] = [];
    const weather = definePiTool({
      name: "weather",
      description: "The weather in a city",
      tier: "read",
      lazy: true,
      parameters: z.object({ city: z.string() }),
      async execute({ city }) {
        ran.push(city);
        return { text: `Sunny in ${city}.` };
      },
    });
    const desk = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [weather] });
    const { outcome, requests } = await answer(
      desk,
      [{ extension: createToolSearchExtension(), tier: () => "read" }],
      [
        call("tool_search", { query: "weather" }, "ts-1"),
        call("weather", { city: "Taipei" }, "w-1"),
        fauxAssistantMessage("Sunny."),
      ],
    );
    expect(outcome).toEqual({ status: "answered", text: "Sunny." });
    expect(offered(requests[0]!)).toEqual(["tool_search"]);
    expect(offered(requests[1]!)).toEqual(["tool_search", "weather"]);
    expect(ran).toEqual(["Taipei"]);
  });

  it("keeps a tool for other tools from the model, and hands a script that calls it its structured output", async () => {
    const notes = defineAgent({ kind: "notes", instructions: "You keep notes.", tools: [countNotes] });
    const script = "const { notes } = await tools.count_notes({}); text(`twice: ${notes * 2}`);";
    const { outcome, requests } = await answer(
      notes,
      [codemode],
      [call("codemode", { code: script }, "cm-1"), fauxAssistantMessage("Six.")],
    );
    expect(outcome).toEqual({ status: "answered", text: "Six." });
    expect(offered(requests[0]!)).toEqual(["codemode"]);
    expect(lastText(requests[1]!)).toContain("twice: 6");
  });

  it("asks before each call a script makes of a tool for other tools, and the script carries on with each decision", async () => {
    const closed: string[] = [];
    const close = definePiTool({
      name: "close_issue",
      description: "Close an issue.",
      tier: "write",
      callers: ["tools"],
      parameters: z.object({ id: z.string() }),
      async execute({ id }) {
        closed.push(id);
        return { text: `Closed #${id}.` };
      },
    });
    const triage = defineAgent({
      kind: "triage",
      instructions: "You triage issues.",
      tools: [close],
      policy: { requiresApproval: ["write"] },
    });
    const { faux, models, model } = fauxModels();
    const script = 'for (const id of ["1", "3"]) text(await tools.close_issue({ id }));';
    faux.setResponses([call("codemode", { code: script }, "cm-1"), fauxAssistantMessage("Closed both.")]);
    const runtime = openRuntime({
      agents: [triage],
      host: memoryHost(),
      models,
      ports: {},
      defaultModel: model,
      extensionsFor: () => [codemode],
    });
    const instance = runtime.get(triage, "alice");
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "Close 1 and 3", requestId: "m1" });
    const asked: unknown[] = [];
    for await (const { event } of session.events()) {
      if (event.type === "approval:request") {
        asked.push({ args: event.args, parent: event.parentToolCallId, closed: [...closed] });
        await session.approve([{ toolCallId: event.toolCallId, approved: true }]);
      }
      if (event.type === "run:end") break;
    }
    const parent = await callId(session, "cm-1");
    expect(asked).toEqual([
      { args: { id: "1" }, parent, closed: [] },
      { args: { id: "3" }, parent, closed: ["1"] },
    ]);
    expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Closed both." });
  });

  it("keeps a tool from scripts, which neither list it nor call it, unless its callers name them", async () => {
    const ran: string[] = [];
    const spec = {
      description: "Read the clock",
      tier: "read",
      parameters: z.object({}),
      execute: async () => {
        ran.push("ran");
        return { text: "Noon." };
      },
    };
    const desk = defineAgent({
      kind: "desk",
      instructions: "You run the desk.",
      tools: [
        defineTool({ ...spec, name: "plain" }),
        definePiTool({ ...spec, name: "pi_plain" }),
        definePiTool({ ...spec, name: "shared", callers: ["model", "tools"] }),
      ],
      output: z.object({}),
    });
    const script = `
      for (const name of ["plain", "pi_plain", "answer", "shared"]) {
        text((await describeTool(name)) === undefined ? "missing " + name : "listed " + name);
        try { await tools[name]({}); text("called " + name); } catch { text("refused " + name); }
      }
    `;
    const { requests } = await answer(
      desk,
      [codemode],
      [call("codemode", { code: script }, "cm-1"), fauxAssistantMessage("Done."), fauxAssistantMessage("Done.")],
    );
    expect(lastText(requests[1]!).match(/(listed|missing|called|refused) \w+/g)).toEqual([
      "missing plain",
      "refused plain",
      "missing pi_plain",
      "refused pi_plain",
      "missing answer",
      "refused answer",
      "listed shared",
      "called shared",
    ]);
    expect(ran).toEqual(["ran"]);
  });

  it("keeps a delegate from scripts, which neither list it nor start it, while the model calls it", async () => {
    const started: string[] = [];
    const voter = defineAgent({ kind: "voter", instructions: "You vote.", tools: [] });
    const propose = defineDelegate({
      name: "propose_order",
      description: "Put an order to the vote",
      tier: "read",
      parameters: z.object({ symbol: z.string() }),
      agents: [voter],
      async start({ symbol }) {
        started.push(symbol);
        return { tasks: [{ agent: voter, task: `Vote on ${symbol}` }] };
      },
      finish: async (_args, { answers }) => ({ text: `Proposed: ${answers[0]!.text}` }),
    });
    const ask = defineDelegate({ name: "ask_voter", description: "Ask a voter", tier: "read", agent: voter });
    const clock = defineTool({
      name: "clock",
      description: "The time",
      tier: "read",
      parameters: z.object({}),
      execute: async () => ({ text: "Noon." }),
    });
    const desk = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [propose, ask, clock] });
    const script = `
      for (const name of ["propose_order", "ask_voter"])
        text((await describeTool(name)) === undefined ? "missing " + name : "listed " + name);
      for (const call of [() => tools.propose_order({ symbol: "SCRIPT" }), () => tools.ask_voter({ task: "SCRIPT" })])
        try { text("answered: " + await call()); } catch { text("refused"); }
    `;
    const { outcome, requests } = await answer(
      desk,
      [codemode],
      [
        call("codemode", { code: script }, "cm-1"),
        call("propose_order", { symbol: "MODEL" }, "p-1"),
        fauxAssistantMessage("Yes."),
        fauxAssistantMessage("Done."),
      ],
    );
    expect(outcome).toEqual({ status: "answered", text: "Done." });
    expect(offered(requests[0]!)).toEqual(["ask_voter", "clock", "codemode", "propose_order"]);
    expect(lastText(requests[1]!).match(/listed \w+|missing \w+|answered: \w+|refused/g)).toEqual([
      "missing propose_order",
      "missing ask_voter",
      "refused",
      "refused",
    ]);
    expect(started).toEqual(["MODEL"]);
    expect(lastText(requests[3]!)).toContain("Proposed: Yes.");
  });

  it("keeps a deferred tool from scripts, which neither list it nor start it, while the model calls it", async () => {
    const started: string[] = [];
    const ask = defineDeferredTool({
      name: "ask_teammate",
      description: "Ask a teammate",
      tier: "read",
      parameters: z.object({ question: z.string() }),
      async start({ question }, { scope, replyTo: { sessionId, toolCallId, token } }) {
        started.push(question);
        await runtime.get(desk, scope.name).session(sessionId).reply({ toolCallId, token, text: "At noon." });
      },
    });
    const desk: AgentDefinition = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [ask] });
    const script = `
      text((await describeTool("ask_teammate")) === undefined ? "missing" : "listed");
      try { text("answered: " + await tools.ask_teammate({ question: "SCRIPT" })); } catch { text("refused"); }
    `;
    const { outcome, requests } = await answer(
      desk,
      [codemode],
      [
        call("codemode", { code: script }, "cm-1"),
        call("ask_teammate", { question: "MODEL" }, "a-1"),
        fauxAssistantMessage("Noon."),
      ],
    );
    expect(outcome).toEqual({ status: "answered", text: "Noon." });
    expect(offered(requests[0]!)).toEqual(["ask_teammate", "codemode"]);
    expect(lastText(requests[1]!).match(/listed|missing|answered: \w+|refused/g)).toEqual(["missing", "refused"]);
    expect(started).toEqual(["MODEL"]);
    expect(lastText(requests[2]!)).toContain("At noon.");
  });

  it("counts a lazy tool and a tool for other tools among a session's tools, so writing them back keeps both", async () => {
    const weather = definePiTool({
      name: "weather",
      description: "The weather in a city",
      tier: "read",
      lazy: true,
      parameters: z.object({ city: z.string() }),
      async execute({ city }) {
        return { text: `Sunny in ${city}.` };
      },
    });
    const clock = defineTool({
      name: "clock",
      description: "The time",
      tier: "read",
      parameters: z.object({}),
      async execute() {
        return { text: "Noon." };
      },
    });
    const desk = defineAgent({ kind: "desk", instructions: "You run the desk.", tools: [weather, countNotes, clock] });
    const place = memoryPlace();
    const { faux, models, model } = fauxModels();
    const requests: Message[][] = [];
    const start = () =>
      openRuntime({
        agents: [desk],
        host: durableMemoryHost(place),
        models,
        ports: {},
        defaultModel: model,
        extensionsFor: () => [{ extension: createToolSearchExtension(), tier: () => "read" }, codemode],
      });
    const ask = async (text: string, steps: readonly FauxResponseStep[]) => {
      faux.setResponses(recorded(steps, requests).respond);
      const session = runtime.get(desk, "alice").session(id);
      return session.wait((await session.submit({ text, requestId: text })).submissionId);
    };
    runtime = start();
    const { id } = await runtime.get(desk, "alice").createSession();
    const settings = () => runtime.get(desk, "alice").session(id).settings();
    expect((await settings()).tools).toEqual(["weather", "count_notes", "clock"]);
    await ask("Find the weather tool", [
      call("tool_search", { query: "weather" }, "ts-1"),
      fauxAssistantMessage("Found."),
    ]);
    expect((await settings()).tools).toEqual(["weather", "count_notes", "clock"]);
    await runtime.close();
    runtime = start();
    const { tools } = await settings();
    expect(tools).toEqual(["weather", "count_notes", "clock"]);
    await runtime.get(desk, "alice").session(id).configure({ tools });
    const script = "const { notes } = await tools.count_notes({}); text(`twice: ${notes * 2}`);";
    expect(
      await ask("Count twice", [call("codemode", { code: script }, "cm-1"), fauxAssistantMessage("Six.")]),
    ).toEqual({ status: "answered", text: "Six." });
    expect(offered(requests.at(-2)!)).toEqual(["clock", "codemode", "tool_search", "weather"]);
    expect(lastText(requests.at(-1)!)).toContain("twice: 6");
    await runtime
      .get(desk, "alice")
      .session(id)
      .configure({ tools: { remove: ["count_notes", "weather"] } });
    expect((await settings()).tools).toEqual(["clock"]);
  });

  it("refuses an agent whose tool takes options of another runtime, also a sub-agent", () => {
    const count = defineTool({
      name: "count_notes",
      description: "Count the notes",
      tier: "read",
      parameters: z.object({}),
      execute: async () => ({ text: "3" }),
    });
    const notes = defineAgent({
      kind: "notes",
      instructions: "You keep notes.",
      tools: [{ ...count, runtime: "other" }],
    });
    const desk = defineAgent({
      kind: "desk",
      instructions: "You run the desk.",
      tools: [defineDelegate({ name: "ask_notes", description: "Ask the notes", tier: "read", agent: notes })],
    });
    const { models } = fauxModels();
    expect(() => createPiRuntime({ agents: [desk], host: memoryHost(), models, ports: {} })).toThrow(
      new TypeError(
        "Tool `count_notes` of agent `notes` takes options of the `other` runtime, which the pi runtime cannot run",
      ),
    );
  });

  it("lists a tool's own namespace in the code mode section", async () => {
    const issues = definePiTool({
      name: "list_issues",
      description: "List the open issues.",
      tier: "read",
      callers: ["tools"],
      namespace: { name: "tracker", description: "The team's issue tracker" },
      parameters: z.object({}),
      async execute() {
        return { text: "none" };
      },
    });
    const triage = defineAgent({ kind: "triage", instructions: "You triage issues.", tools: [issues] });
    const { requests } = await answer(triage, [codemode], [fauxAssistantMessage("Nothing to do.")]);
    expect(JSON.stringify(requests[0])).toContain("The team's issue tracker");
  });

  it("names what each call of a script acted on, in the script's details", async () => {
    const seen: unknown[] = [];
    const open = definePiTool({
      name: "open_issue",
      description: "Open an issue.",
      tier: "write",
      callers: ["tools"],
      parameters: z.object({ title: z.string(), team: z.string().default("core") }),
      structuredOutput: z.object({ id: z.number() }),
      subject({ title, team }, outcome) {
        seen.push(outcome);
        if (title === "Broken") throw new Error("no subject");
        return { team, ...(outcome?.structuredOutput !== undefined && { id: outcome.structuredOutput.id }) };
      },
      async execute({ title }) {
        if (title === "Refused") return { text: "Refused.", isError: true };
        return { text: "Opened #7.", details: { url: "/7" }, structuredOutput: { id: 7 } };
      },
    });
    const triage = defineAgent({ kind: "triage", instructions: "You triage issues.", tools: [open] });
    const code = `for (const title of ["Login fails", "Refused", "Broken"]) {
      await tools.open_issue({ title }).catch(() => undefined);
    }`;
    await answer(triage, [codemode], [call("codemode", { code }, "cm-1"), fauxAssistantMessage("Opened it.")]);
    const instance = runtime.get(triage, "alice");
    const [info] = await instance.listSessions();
    let details: unknown;
    for await (const { event } of instance.session(info!.id).events({ live: false })) {
      if (event.type === "tool:end") details = event.details;
    }
    expect(details).toMatchObject({
      calls: [{ subject: { team: "core", id: 7 } }, { subject: { team: "core" } }, { name: "open_issue" }],
    });
    expect((details as { calls: object[] }).calls[2]).not.toHaveProperty("subject");
    expect(seen).toEqual([
      { details: { url: "/7" }, structuredOutput: { id: 7 } },
      undefined,
      { details: { url: "/7" }, structuredOutput: { id: 7 } },
    ]);
  });

  it("gives a call whose arguments the schema refuses an empty subject, and reports nothing", async () => {
    const asked: string[] = [];
    const remove = definePiTool({
      name: "remove_file",
      description: "Remove a file.",
      tier: "write",
      callers: ["tools"],
      parameters: z.object({ path: z.string().refine((path) => !path.startsWith("/"), "Must be relative") }),
      subject({ path }) {
        asked.push(path);
        return { path };
      },
      async execute() {
        return { text: "Removed." };
      },
    });
    const files = defineAgent({ kind: "files", instructions: "You keep files.", tools: [remove] });
    const code = `for (const path of ["/etc/passwd", "a.txt"]) await tools.remove_file({ path }).catch(() => undefined);`;
    const reports: unknown[] = [];
    const steps = [call("codemode", { code }, "cm-1"), fauxAssistantMessage("Removed it.")];
    await answer(files, [codemode], steps, (report) => reports.push(report));
    const instance = runtime.get(files, "alice");
    const [info] = await instance.listSessions();
    let details: unknown;
    for await (const { event } of instance.session(info!.id).events({ live: false })) {
      if (event.type === "tool:end") details = event.details;
    }
    expect(details).toMatchObject({
      calls: [
        { status: "error", subject: {} },
        { status: "ok", subject: { path: "a.txt" } },
      ],
    });
    expect(asked).toEqual(["a.txt"]);
    expect(reports).toEqual([]);
  });

  it("limits what the model reads of a call's output", async () => {
    const log = definePiTool({
      name: "read_log",
      description: "Read the log",
      tier: "read",
      outputLimits: { maxLines: 1, retain: "head" },
      parameters: z.object({}),
      async execute() {
        return { text: "FIRST-LINE\nSECOND-LINE\nTHIRD-LINE" };
      },
    });
    const ops = defineAgent({ kind: "ops", instructions: "You watch the log.", tools: [log] });
    const { requests } = await answer(ops, [], [call("read_log", {}, "rl-1"), fauxAssistantMessage("Read it.")]);
    expect(lastText(requests[1]!)).toContain("FIRST-LINE");
    expect(lastText(requests[1]!)).not.toContain("THIRD-LINE");
  });
});

describe("definePiTool", () => {
  const spec = {
    name: "count_notes",
    description: "Count the notes",
    tier: "read",
    parameters: z.object({}),
    async execute() {
      return { text: "3" };
    },
  };

  const notes = z.object({ notes: z.number() });
  const forScripts = { ...spec, callers: ["tools"] } as const;

  it("names pi-durable's options as pi-durable does, and marks the tool as pi's", () => {
    const tool = definePiTool({
      ...spec,
      lazy: true,
      callers: ["tools", "tools"],
      structuredOutput: notes,
      execute: async () => ({ text: "3", structuredOutput: { notes: 3 } }),
    });
    expect(tool).toMatchObject({ kind: "app", runtime: "pi", label: "count_notes", replay: "unsafe" });
    expect(tool.pi).toEqual({
      deferred: true,
      callers: ["tools"],
      structuredOutputSchema: {
        type: "object",
        properties: { notes: { type: "number" } },
        required: ["notes"],
        additionalProperties: false,
      },
    });
    expect(definePiTool(spec).pi).toEqual({});
  });

  it("refuses a structuredOutput whose callers let no program in", () => {
    const output = {
      ...spec,
      structuredOutput: notes,
      execute: async () => ({ text: "3", structuredOutput: { notes: 3 } }),
    };
    const refusal = new TypeError('Tool `count_notes` has a `structuredOutput`, so its `callers` must name "tools"');
    expect(() => definePiTool(output)).toThrow(refusal);
    expect(() => definePiTool({ ...output, callers: ["model"] })).toThrow(refusal);
    expect(definePiTool({ ...output, callers: ["model", "tools"] }).pi.callers).toEqual(["model", "tools"]);
  });

  it("refuses a subject whose callers let no program in", () => {
    const subject = () => ({ list: "notes" });
    const refusal = new TypeError('Tool `count_notes` has a `subject`, so its `callers` must name "tools"');
    expect(() => definePiTool({ ...spec, subject })).toThrow(refusal);
    expect(() => definePiTool({ ...spec, callers: ["model"], subject })).toThrow(refusal);
  });

  it("types a tool's calls to return output of its structuredOutput schema, and a tool's without one to return none", () => {
    const wrong = {
      ...forScripts,
      structuredOutput: notes,
      execute: async () => ({ text: "3", structuredOutput: { notes: "3" } }),
    };
    const unasked = { ...forScripts, execute: async () => ({ text: "3", structuredOutput: { notes: 3 } }) };
    const missing = {
      ...forScripts,
      structuredOutput: notes.optional(),
      execute: async () => ({ text: "3", structuredOutput: undefined }),
    };
    // @ts-expect-error Without its structured output.
    definePiTool({ ...forScripts, structuredOutput: notes });
    definePiTool({
      ...forScripts,
      structuredOutput: notes,
      execute: async () => ({ text: "The notes are locked.", isError: true as const }),
    });
    // @ts-expect-error With output the schema refuses.
    definePiTool(wrong);
    // @ts-expect-error With output, but no schema.
    definePiTool(unasked);
    // @ts-expect-error With no output, which a program reads as a failed call, though the schema takes none.
    definePiTool(missing);
    const anything = {
      ...forScripts,
      structuredOutput: z.unknown(),
      execute: async () => ({ text: "3", structuredOutput: undefined }),
    };
    // @ts-expect-error Nor for a schema of anything, which takes null.
    definePiTool(anything);
    definePiTool({
      ...forScripts,
      structuredOutput: z.unknown(),
      execute: async () => ({ text: "none", structuredOutput: null }),
    });
    const maybe = (enabled: boolean) => ({
      ...forScripts,
      structuredOutput: enabled ? notes : undefined,
      execute: async () => ({ text: "3", structuredOutput: { notes: 3 } }),
    });
    // @ts-expect-error With a schema that may be absent, whose tool would return output without one.
    definePiTool(maybe(false));
    const count = definePiTool({
      ...forScripts,
      structuredOutput: notes,
      execute: async () => ({ text: "3", structuredOutput: { notes: 3 } }),
    });
    expectTypeOf<Awaited<ReturnType<typeof count.execute>>["structuredOutput"]>().toEqualTypeOf<
      { notes: number } | undefined
    >();
  });

  it("types a tool whose call names its ports, and takes a PiToolSpec as it is", () => {
    interface Ports {
      readonly notes: readonly string[];
    }
    type Counted = PiToolSpec<Ports, typeof spec.parameters, JsonValue, typeof notes>;
    type Plain = PiToolSpec<Ports, typeof spec.parameters, JsonValue, undefined>;
    definePiTool<Ports>({ ...forScripts, execute: async (_args, { ports }) => ({ text: String(ports.notes.length) }) });
    const named = {
      ...forScripts,
      structuredOutput: notes,
      execute: async () => ({ text: "3", structuredOutput: { notes: "3" } }),
    };
    // @ts-expect-error A call that names its ports alone names no schema either, so its schema is refused.
    definePiTool<Ports>(named);
    const counted: Counted = {
      ...forScripts,
      structuredOutput: notes,
      execute: async (_args, { ports }) => ({ text: "3", structuredOutput: { notes: ports.notes.length } }),
    };
    expectTypeOf(definePiTool(counted)).toEqualTypeOf<
      PiToolDefinition<Ports, typeof spec.parameters, JsonValue, typeof notes>
    >();
    const plain: Plain = spec;
    expectTypeOf(definePiTool(plain)).toEqualTypeOf<
      PiToolDefinition<Ports, typeof spec.parameters, JsonValue, undefined>
    >();
    // A spec of a tool with a schema holds it.
    expectTypeOf({ ...counted, structuredOutput: undefined }).not.toExtend<Counted>();
  });

  it.each([[[]], [["agents"]]])("refuses callers %j", (callers) => {
    expect(() => definePiTool({ ...forScripts, callers: callers as never })).toThrow(
      new TypeError('Tool `count_notes`\'s `callers` must name "model", "tools" or both'),
    );
  });
});
