// Each test expects what the core docs' "Structured answers" says.

import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as z from "zod";

import { ANSWER_INSTRUCTIONS, defineAgent, defineTool, instructionsOf, isGated, replyAnswer } from "../src/index.ts";
import type { AgentDefinition, AgentDefinitionInput, AnsweringAgent, Schema } from "../src/index.ts";

const invoice = z.object({ vendor: z.string(), amount: z.number(), note: z.string().optional() });
const look = defineTool({
  name: "look",
  description: "Look",
  tier: "read",
  parameters: z.object({}),
  async execute() {
    return { text: "" };
  },
});

const reply = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  content,
  api: "faux",
  provider: "faux",
  model: "faux-1",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 0,
});

const call = (name: string, args: ToolCall["arguments"]): ToolCall => ({
  type: "toolCall",
  id: `${name}-1`,
  name,
  arguments: args,
});

describe("an agent's output", () => {
  const agent = defineAgent({ kind: "extractor", instructions: "Read it.", tools: [look], output: invoice });

  it("gives the agent an answer tool beside its tools, typed by the output", () => {
    expect(agent.answer.name).toBe("answer");
    expect(agent.answer.jsonSchema.schema).toMatchObject({ type: "object", required: ["vendor", "amount"] });
    expect(agent.tools.map((tool) => tool.name)).toEqual(["look"]);
    expect(agent.tool("answer")).toBeUndefined();
    expectTypeOf<ReturnType<typeof agent.output.parse>>().toEqualTypeOf<{
      vendor: string;
      amount: number;
      note?: string | undefined;
    }>();
    expectTypeOf(defineAgent({ kind: "plain", instructions: "", tools: [] }).output).toEqualTypeOf<
      Schema | undefined
    >();
  });

  it("keeps the output's type when the call names its ports, and refuses an output when it names its ports alone", () => {
    interface Ports {
      readonly invoices: Map<string, string>;
    }
    const named = defineAgent<Ports, typeof invoice>({ kind: "named", instructions: "", tools: [], output: invoice });
    expectTypeOf<ReturnType<typeof named.output.parse>>().toEqualTypeOf<z.output<typeof invoice>>();
    expectTypeOf(defineAgent<Ports>({ kind: "plain", instructions: "", tools: [look] }).output).toEqualTypeOf<
      Schema | undefined
    >();
    // @ts-expect-error -- naming `Ports` alone would lose the output's type
    defineAgent<Ports>({ kind: "partial", instructions: "", tools: [], output: invoice });
  });

  it("takes an input the app typed itself, with an output or without one", () => {
    interface Ports {
      readonly invoices: Map<string, string>;
    }
    const plain: AgentDefinitionInput<Ports> = { kind: "plain", instructions: "", tools: [] };
    expectTypeOf(defineAgent(plain)).toEqualTypeOf<AgentDefinition<Ports>>();
    const answering: AgentDefinitionInput<Ports, typeof invoice> = {
      kind: "answering",
      instructions: "",
      tools: [],
      output: invoice,
    };
    expectTypeOf(defineAgent(answering)).toEqualTypeOf<AnsweringAgent<Ports, typeof invoice>>();
    // @ts-expect-error -- an input with an output names its schema
    const unnamed: AgentDefinitionInput<Ports> = { kind: "unnamed", instructions: "", tools: [], output: invoice };
    expect(unnamed.kind).toBe("unnamed");
  });

  it("refuses an output that is no object schema, and a tool of its own named answer", () => {
    expect(() => defineAgent({ kind: "a", instructions: "", tools: [], output: z.string() })).toThrow(
      /output must be an object schema/,
    );
    const answer = defineTool({ ...look, name: "answer" });
    expect(() => defineAgent({ kind: "b", instructions: "", tools: [answer], output: invoice })).toThrow(
      /may not declare one/,
    );
    expect(defineAgent({ kind: "c", instructions: "", tools: [answer] }).tool("answer")).toBe(answer);
  });

  it("asks the agent to answer with the tool, and no approval gates it", () => {
    expect(instructionsOf(agent)).toBe(`Read it.\n\n${ANSWER_INSTRUCTIONS}`);
    const gatesAll = defineAgent({
      kind: "d",
      instructions: "",
      tools: [],
      output: invoice,
      policy: { requiresApproval: () => true },
    });
    expect(instructionsOf(gatesAll)).toBe(ANSWER_INSTRUCTIONS);
    expect(isGated(gatesAll, gatesAll.answer)).toBe(false);
    expect(isGated(gatesAll, gatesAll.answer, ["answer"])).toBe(false);
    expect(isGated(gatesAll, { name: "answer" })).toBe(false);
  });
});

describe("a reply's answer", () => {
  const agent = defineAgent({ kind: "extractor", instructions: "", tools: [], output: invoice });

  it("is the last answer call the output takes, without the nulls of optional fields", () => {
    const data = { vendor: "Acme", amount: 12 };
    expect(
      replyAnswer(
        agent,
        reply([
          { type: "text", text: "Here." },
          call("answer", { ...data, note: null }),
          call("answer", { vendor: "Acme", amount: "twelve" }),
        ]),
      ),
    ).toEqual({ text: JSON.stringify(data), data });
  });

  it("is a reply's JSON text, fenced or not, when it calls no answer, and its text alone otherwise", () => {
    const data = { vendor: "Acme", amount: 3 };
    for (const text of [
      JSON.stringify(data),
      "```json\n" + JSON.stringify(data) + "\n```",
      ' ```\n{"vendor":"Acme","amount":3}\n``` ',
    ]) {
      expect(replyAnswer(agent, reply([{ type: "text", text }]))).toEqual({ text: JSON.stringify(data), data });
    }
    expect(replyAnswer(agent, reply([{ type: "text", text: "No idea." }]))).toEqual({ text: "No idea." });
    expect(replyAnswer(agent, reply([{ type: "text", text: '{"vendor":1}' }]))).toEqual({ text: '{"vendor":1}' });
    // A reply whose only answer call the output refuses has no answer, whatever its text.
    expect(
      replyAnswer(agent, reply([{ type: "text", text: JSON.stringify(data) }, call("answer", { amount: 1 })])),
    ).toEqual({ text: JSON.stringify(data) });
  });

  it("is a reply's text for an agent without an output", () => {
    const plain = defineAgent({ kind: "plain", instructions: "", tools: [] });
    expect(replyAnswer(plain, reply([{ type: "text", text: '{"vendor":"Acme","amount":3}' }]))).toEqual({
      text: '{"vendor":"Acme","amount":3}',
    });
  });
});
