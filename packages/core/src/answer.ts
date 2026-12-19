import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

import type { AgentDefinition } from "./agent.ts";
import type { JsonValue } from "./json.ts";
import { omitOfferedNulls, toolJsonSchema, validated } from "./schema.ts";
import type { Schema } from "./schema.ts";
import type { AppToolDefinition } from "./tool.ts";

/** The name of the tool an agent with an `output` answers with. */
export const ANSWER_TOOL = "answer";

/** What an agent with an `output` reads after its instructions. */
export const ANSWER_INSTRUCTIONS =
  "Give your final answer by calling the `answer` tool, alone, with the answer as its arguments, never as text. The run ends with it.";

/**
 * The tool the agent of `kind` answers with: its parameters are the agent's `output`, and a call of it alone ends the
 * run. A refusal of the schema names the agent's output, since the app declared no such tool.
 */
export function answerTool(kind: string, output: Schema): AppToolDefinition {
  return Object.freeze({
    kind: "app",
    name: ANSWER_TOOL,
    description:
      "Give your final answer as this tool's arguments. Call it alone, once you have the answer: the run ends with it.",
    label: "Answer",
    tier: ANSWER_TOOL,
    replay: "safe",
    parameters: output,
    jsonSchema: toolJsonSchema(`Agent \`${kind}\`'s output`, output),
    async execute() {
      return { text: "Answered." };
    },
  });
}

/** The system prompt of an agent: its instructions, and how it answers when it has an `output`. */
export function instructionsOf(agent: AgentDefinition): string {
  if (agent.answer === undefined) return agent.instructions;
  return agent.instructions === "" ? ANSWER_INSTRUCTIONS : `${agent.instructions}\n\n${ANSWER_INSTRUCTIONS}`;
}

const FENCED = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/;

function jsonOf(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(FENCED.exec(trimmed)?.[1] ?? trimmed);
  } catch {
    return undefined;
  }
}

/**
 * The answer a run's last reply gives, by an agent with an `output`: the arguments of its last call of `answer` that
 * the output takes, else its text when that is JSON the output takes. `data` is that JSON, and `text` its JSON text. An
 * agent without an output, or a reply that gives no such answer, answers with the reply's text alone.
 */
export function replyAnswer(
  agent: AgentDefinition,
  message: AssistantMessage,
): { readonly text: string; readonly data?: JsonValue } {
  const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  const tool = agent.answer;
  if (tool === undefined) return { text };
  const fits = (value: unknown): value is JsonValue => value !== undefined && validated(tool.parameters, value).success;
  const calls = message.content.flatMap((part) => (part.type === "toolCall" && part.name === tool.name ? [part] : []));
  for (const call of calls.toReversed()) {
    const data = omitOfferedNulls(tool.jsonSchema.schema, call.arguments);
    if (fits(data)) return { text: JSON.stringify(data), data };
  }
  if (calls.length > 0) return { text };
  const data = jsonOf(text);
  return fits(data) ? { text: JSON.stringify(data), data } : { text };
}

/**
 * Whether `messages`, a session's context, end in a round of the agent's `answer` alone whose every call returned
 * without an error: a run that answered with it, which a `continue` finds nothing to answer after, as after a reply.
 */
export function endsAnswered(agent: AgentDefinition, messages: readonly Message[]): boolean {
  const name = agent.answer?.name;
  if (name === undefined) return false;
  const context = messages.filter((message) => message.role !== "system");
  const at = context.findLastIndex((message) => message.role === "assistant");
  const reply = context[at];
  if (reply?.role !== "assistant") return false;
  const calls = reply.content.flatMap((part) => (part.type === "toolCall" ? [part] : []));
  if (calls.length === 0 || calls.some((call) => call.name !== name)) return false;
  const results = context.slice(at + 1);
  return (
    results.length === calls.length &&
    results.every(
      (message) =>
        message.role === "toolResult" && !message.isError && calls.some((call) => call.id === message.toolCallId),
    )
  );
}
