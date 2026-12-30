import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

import { imageSchema, MAX_TITLE_LENGTH, replyAddressSchema, titleOf } from "@chia1104/motoko-wire";
import type { Image, RunStatus } from "@chia1104/motoko-wire";

import type { AgentDefinition, ModelRef } from "./agent.ts";
import { isJsonObject } from "./json.ts";
import type { JsonObject } from "./json.ts";
import type {
  ApprovalRule,
  ContinueInput,
  InputApprovalRule,
  InputChange,
  SubmitInput,
  ToolSelection,
} from "./session.ts";

/** Every thinking level. Its type names each, so a level pi-ai adds fails to typecheck until it is listed here. */
export const THINKING_LEVELS: { readonly [Level in ModelThinkingLevel]: Level } = {
  off: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const count = { takes: (limit: number) => Number.isSafeInteger(limit) && limit >= 1, is: "an integer of 1 or more" };

/** The limits of one run, each with the numbers it takes and what those are in words. */
export const RUN_LIMITS = {
  maxTurns: count,
  maxToolCalls: count,
  maxRunCost: { takes: (limit: number) => Number.isFinite(limit) && limit > 0, is: "a finite number above 0" },
} as const;

/** An `ApprovalRule` as a runtime stores it: checked, and copied into plain JSON. */
export type StoredApprovalRule = string[] | { add?: string[]; remove?: string[] };

const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);

function stringsOf(value: unknown, what: string): string[] {
  if (!isList(value) || !value.every((item) => typeof item === "string")) {
    throw new TypeError(`${what} must be a list of strings`);
  }
  return [...value];
}

/**
 * Checks a session's approval rule against `tiers`, those its agent has, and copies it. Throws a `TypeError` for a rule
 * that is not one, or that names another tier.
 */
export function storedRule(kind: string, tiers: ReadonlySet<string>, rule: ApprovalRule): StoredApprovalRule {
  const known = (list: readonly string[], what: string) => {
    for (const tier of list) {
      if (!tiers.has(tier))
        throw new TypeError(`${what} names tier \`${tier}\`, which agent \`${kind}\` does not have`);
    }
    return [...list];
  };
  if (isList(rule)) return known(stringsOf(rule, "`requiresApproval`"), "`requiresApproval`");
  if (typeof rule !== "object" || rule === null) {
    throw new TypeError("`requiresApproval` must be a list of tiers or `{ add?, remove? }`");
  }
  const { add, remove } = rule;
  return {
    ...(add !== undefined && { add: known(stringsOf(add, "`requiresApproval.add`"), "`requiresApproval.add`") }),
    ...(remove !== undefined && {
      remove: known(stringsOf(remove, "`requiresApproval.remove`"), "`requiresApproval.remove`"),
    }),
  };
}

/** A `ToolSelection` as a runtime stores it: checked, and copied into plain JSON. */
export type StoredToolSelection = string[] | { remove: string[] };

/**
 * Checks a session's tool selection against its agent's tools, and copies it in the form it was given, so that it
 * keeps its meaning when the agent's tools change. Throws a `TypeError` for a selection that is not one, or that names a
 * tool the agent lacks.
 */
export function storedTools(agent: AgentDefinition, selection: ToolSelection): StoredToolSelection {
  const list = isList(selection);
  const names = list
    ? stringsOf(selection, "`tools`")
    : typeof selection === "object" && selection !== null && "remove" in selection
      ? stringsOf(selection.remove, "`tools.remove`")
      : undefined;
  if (names === undefined) throw new TypeError("`tools` must be a list of tool names or `{ remove }`");
  for (const name of names) {
    if (agent.tool(name) === undefined) throw new TypeError(`Agent \`${agent.kind}\` has no tool \`${name}\``);
  }
  return list ? names : { remove: names };
}

/**
 * The agent's tools a stored selection leaves now, in the agent's order: every one without a selection, only those a
 * list names, or every one but those `remove` names. So a tool the agent gained since the selection is left out by a
 * list and kept by `{ remove }`, and a name the agent no longer has leaves nothing.
 */
export function enabledTools(agent: AgentDefinition, selection: StoredToolSelection | undefined): string[] {
  const names = agent.tools.map((tool) => tool.name);
  if (selection === undefined) return names;
  const list = isList(selection);
  const named = new Set(list ? selection : selection.remove);
  return names.filter((name) => named.has(name) === list);
}

/**
 * The model of a session of `agent`: the one named, else the agent's, else the runtime's default. Throws a `TypeError`
 * when there is none.
 */
export function sessionModel(
  agent: AgentDefinition,
  named: ModelRef | null | undefined,
  fallback: ModelRef | undefined,
): ModelRef {
  const model = named ?? agent.model ?? fallback;
  if (model === undefined) {
    throw new TypeError(`A session of \`${agent.kind}\` needs a model: name one, or give the agent or the runtime one`);
  }
  return { provider: model.provider, modelId: model.modelId };
}

/**
 * An input's `configure` as a runtime keeps it until a run takes the input, as plain JSON: its model resolved, so
 * `null` is the model a new session gets, and its tools checked. `null` puts back the runtime's default for the other
 * fields.
 */
export interface StoredInputChange {
  model?: ModelRef;
  thinkingLevel?: ModelThinkingLevel | null;
  maxTurns?: number | null;
  maxToolCalls?: number | null;
  maxRunCost?: number | null;
  tools?: StoredToolSelection | null;
}

/**
 * Checks a change of a session's model, thinking level, limits of a run and tools, as an input's `configure`,
 * `configure` and `createSession` name it, and copies it, or `undefined` for one that changes nothing. Throws a
 * `TypeError` for a model or tools it refuses, and a `RangeError` for a limit that `RUN_LIMITS` does not take.
 */
export function storedInputChange(
  agent: AgentDefinition,
  change: InputChange,
  fallback: ModelRef | undefined,
): StoredInputChange | undefined {
  if (typeof change !== "object" || change === null || isList(change)) {
    throw new TypeError("`configure` is not an object of what the session runs with");
  }
  const { model, thinkingLevel, maxTurns, maxToolCalls, maxRunCost, tools } = change;
  for (const [name, limit] of Object.entries({ maxTurns, maxToolCalls, maxRunCost })) {
    const { takes, is } = RUN_LIMITS[name as keyof typeof RUN_LIMITS];
    if (limit !== undefined && limit !== null && !takes(limit)) {
      throw new RangeError(`\`${name}\` must be ${is}, got ${String(limit)}`);
    }
  }
  const stored: StoredInputChange = {
    ...(model !== undefined && { model: sessionModel(agent, model, fallback) }),
    ...(thinkingLevel !== undefined && { thinkingLevel }),
    ...(maxTurns !== undefined && { maxTurns }),
    ...(maxToolCalls !== undefined && { maxToolCalls }),
    ...(maxRunCost !== undefined && { maxRunCost }),
    ...(tools !== undefined && { tools: tools === null ? null : storedTools(agent, tools) }),
  };
  return Object.keys(stored).length === 0 ? undefined : stored;
}

/** The change of inputs one run takes, in the order submitted: a later input's field wins over an earlier one's. */
export function mergedChange(changes: readonly (StoredInputChange | undefined)[]): StoredInputChange | undefined {
  const merged: StoredInputChange = Object.assign({}, ...changes.filter((change) => change !== undefined));
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/** Why `submit` refuses its `configure`, or `undefined` for none. A steer joins the run going on, so it takes none. */
export function refusedConfigure(input: SubmitInput): string | undefined {
  if (input.configure === undefined) return undefined;
  return input.whenBusy === "steer"
    ? 'A steer joins the run going on: `whenBusy: "steer"` takes no `configure`'
    : undefined;
}

/** Why `rename` refuses a title, or `undefined` for a title it takes. */
export function refusedTitle(title: unknown): string | undefined {
  if (typeof title !== "string" || !title.isWellFormed()) return "A title is a string of well-formed Unicode";
  const named = titleOf(title);
  if (named === undefined) return "A title is not blank";
  return [...title.replace(/\s+/g, " ").trim()].length > MAX_TITLE_LENGTH
    ? `A title is at most ${MAX_TITLE_LENGTH} characters`
    : undefined;
}

/**
 * What the model reads as the result of a declined call: `This call was declined.`, followed by the decision's comment
 * when it has one that is not blank. It names no one, so it reads true whoever the app's prompt says decides.
 */
export function declinedText(comment: string | undefined): string {
  return comment === undefined || comment.trim().length === 0
    ? "This call was declined."
    : `This call was declined: ${comment}`;
}

const ANSWER_NOW = "Answer now with what you have, and say what you could not finish.";

/** What the model reads as the result of a call past its run's `maxToolCalls`, which did not run. */
export const toolCallLimitText = (limit: number): string =>
  `This run has used its limit of ${limit} tool call${limit === 1 ? "" : "s"}, so this call did not run. ` + ANSWER_NOW;

/** What the model reads as the result of a call of a run that cost its `maxRunCost`, which did not run. */
export const RUN_COST_LIMIT_TEXT = `This run has reached its cost limit, so this call did not run. ${ANSWER_NOW}`;

/**
 * What makes a call of `tool` wait for a decision. `operator` is a tier its run's inputs `add`, or a tier that is not
 * known, and only an operator decides it. `policy` is the session's rule, or else the agent's policy, and the app's
 * `autoApprove` may decide it before an operator is asked. `undefined` lets the call run. The agent's `answer` never
 * waits.
 */
export function gateOf(
  agent: AgentDefinition,
  tool: { readonly name: string; readonly tier?: string | undefined },
  rule?: ApprovalRule,
  inputs: readonly InputApprovalRule[] = [],
): "operator" | "policy" | undefined {
  const { tier, name } = tool;
  if (name === agent.answer?.name) return undefined;
  if (tier === undefined || inputs.some(({ add }) => add.includes(tier))) return "operator";
  return ruled(agent, tier, name, rule) ? "policy" : undefined;
}

function ruled(agent: AgentDefinition, tier: string, name: string, rule: ApprovalRule | undefined): boolean {
  if (rule === undefined) return agent.policy.requiresApproval(tier, name);
  if (isList(rule)) return rule.includes(tier);
  const { add, remove } = rule;
  if (remove?.includes(tier)) return false;
  return add?.includes(tier) === true || agent.policy.requiresApproval(tier, name);
}

/**
 * Whether a call of `tool` waits for a decision under a session's rule, or else the agent's policy, with the tiers its
 * run's inputs `add` gated whatever those say, as `gateOf` says why.
 */
export function isGated(
  agent: AgentDefinition,
  tool: { readonly name: string; readonly tier?: string | undefined },
  rule?: ApprovalRule,
  inputs: readonly InputApprovalRule[] = [],
): boolean {
  return gateOf(agent, tool, rule, inputs) !== undefined;
}

/**
 * Why `submit` refuses an ask (`replyTo`), or `undefined` for one it takes. `canReply` says the runtime has a
 * `deliverReply`. An ask always queues, since its answer is the answer of a run of its own, and takes no `context`,
 * `metadata`, `details`, `requiresApproval`, `configure` or `images`.
 */
export function refusedAsk(input: SubmitInput, canReply: boolean): string | undefined {
  if (input.context !== undefined) return "An ask takes no `context`";
  if (input.metadata !== undefined) return "An ask takes no `metadata`";
  if (input.details !== undefined) return "An ask takes no `details`";
  if (input.requiresApproval !== undefined) return "An ask takes no `requiresApproval`";
  if (input.configure !== undefined) return "An ask takes no `configure`";
  if (input.images !== undefined) return "An ask takes no `images`";
  if (!canReply) return "This runtime cannot reply to an ask: it has no `deliverReply`";
  if (input.whenBusy === "reject") return 'An ask always queues: `replyTo` takes no `whenBusy: "reject"`';
  if (input.whenBusy === "steer") return 'An ask always queues: `replyTo` takes no `whenBusy: "steer"`';
  if (!replyAddressSchema.safeParse(input.replyTo).success) return "`replyTo` is not a reply address";
  return undefined;
}

/**
 * Why `submit` or `continue` refuses its `requiresApproval`, or `undefined` for none or `{ add }` naming only tiers in
 * `tiers`, those the agent has.
 */
export function refusedInputRule(
  kind: string,
  tiers: ReadonlySet<string>,
  { requiresApproval: rule }: SubmitInput | ContinueInput,
): string | undefined {
  if (rule === undefined) return undefined;
  const shaped =
    typeof rule === "object" &&
    rule !== null &&
    !isList(rule) &&
    Object.keys(rule).every((key) => key === "add") &&
    isList(rule.add) &&
    rule.add.every((tier) => typeof tier === "string");
  if (!shaped) return "`requiresApproval` is `{ add }`, a list of the tiers it gates as well";
  const unknown = rule.add.find((tier) => !tiers.has(tier));
  return unknown === undefined
    ? undefined
    : `\`requiresApproval\` names tier \`${unknown}\`, which agent \`${kind}\` does not have`;
}

/**
 * The rule a runtime keeps with an input or a continue, once `refusedInputRule` took it: its tiers once each, in plain
 * JSON, or `undefined` for one that gates no tier.
 */
export function inputRule({ requiresApproval: rule }: SubmitInput | ContinueInput): { add: string[] } | undefined {
  if (rule === undefined || rule.add.length === 0) return undefined;
  return { add: [...new Set(rule.add)] };
}

/** Why `submit` refuses its `context`, or `undefined` for none or a string. */
export function refusedContext({ context }: SubmitInput): string | undefined {
  return context === undefined || typeof context === "string" ? undefined : "`context` is not a string";
}

/** An input's `context` as its history entry keeps it, a text for each, once `refusedContext` took it. */
export const inputContext = ({ context }: SubmitInput): string[] =>
  context === undefined || context.trim() === "" ? [] : [context];

/** Why `submit` refuses its `details`, or `undefined` for none or a JSON object. */
export function refusedDetails({ details }: SubmitInput): string | undefined {
  return details === undefined || isJsonObject(details) ? undefined : "`details` is not a JSON object";
}

/** Why `submit` refuses its `metadata`, or `undefined` for none or a JSON object. */
export function refusedMetadata({ metadata }: Pick<SubmitInput, "metadata">): string | undefined {
  return metadata === undefined || isJsonObject(metadata) ? undefined : "`metadata` is not a JSON object";
}

/** A session's `metadata` as given. Throws a `TypeError` unless it is a JSON object. */
export function storedMetadata(metadata: JsonObject): JsonObject {
  const refused = refusedMetadata({ metadata });
  if (refused !== undefined) throw new TypeError(refused);
  return metadata;
}

/** Each image as the schema parses it, `{ mimeType, data }` and nothing else, or `undefined` for anything else. */
function parsedImages(value: unknown): Image[] | undefined {
  if (!isList(value)) return undefined;
  const images: Image[] = [];
  for (const image of value) {
    const parsed = imageSchema.safeParse(image);
    if (!parsed.success) return undefined;
    images.push(parsed.data);
  }
  return images;
}

/** Why `submit` refuses its `images`, or `undefined` for none or a list of images of a type a model takes. */
export function refusedImages({ images }: SubmitInput): string | undefined {
  if (images === undefined || parsedImages(images) !== undefined) return undefined;
  return "`images` is not a list of images: base64 `data` and a `mimeType` of image/png, image/jpeg, image/gif or image/webp";
}

/**
 * The images `submit` stores, once `refusedImages` took them: `{ mimeType, data }` alone, so no other field of the app's
 * reaches the model, the log or a client.
 */
export function submittedImages({ images }: SubmitInput): Image[] {
  return (images ?? []).map(({ mimeType, data }) => ({ mimeType, data }));
}

/**
 * A tool result's images, as their schema parses them, for the model to read. Throws a `TypeError` for anything but a
 * list of images.
 */
export function resultImages(toolName: string, images: unknown): readonly Image[] {
  if (images === undefined) return [];
  const parsed = parsedImages(images);
  if (parsed === undefined)
    throw new TypeError(`Tool \`${toolName}\` returned \`images\` that are not a list of images`);
  return parsed;
}

/**
 * The status `listSessions` shows for a session: its own, or `awaiting_approval` while a call of one of its child
 * sessions, at any depth, waits for a decision. `statuses` holds each session that is not idle, and `parentOf` names the
 * session that owns a child session.
 */
export function listedStatus(
  sessionId: string,
  statuses: ReadonlyMap<string, RunStatus>,
  parentOf: (sessionId: string) => string | undefined,
): RunStatus {
  const own = statuses.get(sessionId) ?? "idle";
  if (own === "awaiting_approval") return own;
  for (const [id, status] of statuses) {
    if (status !== "awaiting_approval") continue;
    for (let parent = parentOf(id); parent !== undefined; parent = parentOf(parent)) {
      if (parent === sessionId) return "awaiting_approval";
    }
  }
  return own;
}
