import { UNKNOWN_TIER } from "@chia1104/motoko-wire";

import { ANSWER_TOOL, answerTool } from "./answer.ts";
import type { Schema } from "./schema.ts";
import { scopePartProblem } from "./scope.ts";
import type { AppToolDefinition, ToolDefinition } from "./tool.ts";

/** A model by its provider and the provider's id for it, which the app's `Models` resolves. Never a credential. */
export interface ModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export interface AgentPolicy {
  /** Whether a call of a tool of `tier` waits for an operator's decision before it runs. */
  requiresApproval(tier: string, toolName: string): boolean;
}

/** What every agent's input holds, but its `output`. */
export interface AgentInputBase<Ports> {
  /** The agent kind. With an instance's name it forms the instance's `StorageScope`. */
  readonly kind: string;
  /** The system prompt, rendered before every request. */
  readonly instructions: string;
  readonly tools: readonly ToolDefinition<Ports>[];
  /** The tiers that need approval, or a function that decides it. By default no tier needs approval. */
  readonly policy?: { readonly requiresApproval: readonly string[] | AgentPolicy["requiresApproval"] };
  /**
   * Tiers a `requiresApproval` rule may name though no tool has one, such as a tier an app extension's tools take only
   * at times. A rule may always name the tiers the agent's tools have.
   */
  readonly tiers?: readonly string[];
  /** The model a new session uses unless it names one. */
  readonly model?: ModelRef;
}

/**
 * What `defineAgent` takes. `Output` is the schema of the agent's answer, which the input then holds, or `undefined`
 * for an agent that answers in text alone.
 */
export type AgentDefinitionInput<Ports, Output extends Schema | undefined = undefined> = AgentInputBase<Ports> &
  ([Output] extends [Schema]
    ? {
        /**
         * The schema of the agent's answer, an object schema. The agent then answers by calling the tool `answer`,
         * whose parameters it is, and `wait` hands back the answer as `data`.
         */
        readonly output: Output;
      }
    : { readonly output?: undefined });

/**
 * What an agent is, without ports or credentials, so a client or a capability listing can import it. `Ports` is the
 * ports its tools need. It appears only in parameter positions, so an agent that needs fewer ports fits a runtime that
 * has more.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- any agent fits, whatever its ports
export interface AgentDefinition<Ports = any> {
  readonly kind: string;
  readonly instructions: string;
  readonly tools: readonly ToolDefinition<Ports>[];
  readonly policy: AgentPolicy;
  /** The tiers a session's or an input's `requiresApproval` may name: its tools', and those it declares besides. */
  readonly tiers: ReadonlySet<string>;
  readonly model?: ModelRef;
  /** The schema of the agent's answer. */
  readonly output?: Schema;
  /**
   * The tool the agent answers with when it has an `output`: `answer`, whose parameters are the output. It is no tool
   * of `tools`: every session offers it, no approval gates it, and a round that calls it alone ends the run.
   */
  readonly answer?: AppToolDefinition;
  /** The tool of a name among `tools`, if the agent has one. */
  tool(name: string): ToolDefinition<Ports> | undefined;
}

/** An agent with an `output`, which keeps the output's type, so the app validates an answer's `data` with it. */
export type AnsweringAgent<Ports, Output extends Schema> = AgentDefinition<Ports> & {
  readonly output: Output;
  readonly answer: AppToolDefinition;
};

/**
 * Declares an agent. One with an `output` keeps its type: a call that names `Ports` alone takes no output, since the
 * output's type would be lost, so such an agent names its ports in its tools (`ToolContext<Ports>`) or names both.
 */
// No defaults: a call that names `Ports` alone infers no schema, so it takes the overload without one.
export function defineAgent<Ports, Output extends Schema>(
  input: AgentDefinitionInput<Ports, Output>,
): AnsweringAgent<Ports, Output>;
export function defineAgent<Ports = unknown>(input: AgentDefinitionInput<Ports>): AgentDefinition<Ports>;
export function defineAgent<Ports>(
  input: AgentInputBase<Ports> & { readonly output?: Schema | undefined },
): AgentDefinition<Ports> {
  const problem = scopePartProblem(input.kind);
  if (problem !== undefined) throw new TypeError(`An agent's kind ${problem}`);
  const byName = new Map<string, ToolDefinition<Ports>>();
  for (const tool of input.tools) {
    if (byName.has(tool.name)) throw new TypeError(`Agent \`${input.kind}\` declares tool \`${tool.name}\` twice`);
    byName.set(tool.name, tool);
  }
  const { output } = input;
  let answer: AppToolDefinition | undefined;
  if (output !== undefined) {
    if (byName.has(ANSWER_TOOL)) {
      throw new TypeError(
        `Agent \`${input.kind}\` has an output, so it answers with tool \`${ANSWER_TOOL}\` and may not declare one`,
      );
    }
    answer = answerTool(input.kind, output);
  }
  for (const tier of input.tiers ?? []) {
    if (typeof tier !== "string" || tier.length === 0) {
      throw new TypeError(`Agent \`${input.kind}\` declares a tier that is not a non-empty string`);
    }
    if (tier === UNKNOWN_TIER) {
      throw new TypeError(
        `Agent \`${input.kind}\` declares tier \`${UNKNOWN_TIER}\`, which is that of a tool without one, and no rule may name it`,
      );
    }
  }
  const rule = input.policy?.requiresApproval ?? [];
  const requiresApproval: AgentPolicy["requiresApproval"] =
    typeof rule === "function" ? rule : (tier) => rule.includes(tier);
  return Object.freeze({
    kind: input.kind,
    instructions: input.instructions,
    tools: Object.freeze([...input.tools]),
    policy: Object.freeze({ requiresApproval }),
    tiers: new Set([...input.tools.map((tool) => tool.tier), ...(input.tiers ?? [])]),
    ...(input.model !== undefined && { model: input.model }),
    ...(output !== undefined && answer !== undefined && { output, answer }),
    tool: (name: string) => byName.get(name),
  });
}

/**
 * Throws a `TypeError` for an agent with a tool that carries the options of a runtime other than `runtime`. A runtime
 * whose tools carry no options of its own gives none. `name` is what the message calls the refusing runtime.
 */
export function assertRunnable(agents: Iterable<AgentDefinition>, name: string, runtime?: string): void {
  for (const agent of agents) {
    for (const tool of agent.tools) {
      if (tool.kind === "app" && tool.runtime !== undefined && tool.runtime !== runtime) {
        throw new TypeError(
          `Tool \`${tool.name}\` of agent \`${agent.kind}\` takes options of the \`${tool.runtime}\` runtime, which the ${name} runtime cannot run`,
        );
      }
    }
  }
}

/** Every agent `roots` reach, sub-agents included, by kind. Throws a `TypeError` for two definitions of one kind. */
export function agentsOf(roots: readonly AgentDefinition[]): Map<string, AgentDefinition> {
  const agents = new Map<string, AgentDefinition>();
  const visit = (agent: AgentDefinition) => {
    const known = agents.get(agent.kind);
    if (known === agent) return;
    if (known !== undefined) throw new TypeError(`Two agent definitions of kind \`${agent.kind}\``);
    agents.set(agent.kind, agent);
    for (const tool of agent.tools) if (tool.kind === "delegate") tool.agents.forEach(visit);
  };
  for (const root of roots) visit(root);
  return agents;
}
