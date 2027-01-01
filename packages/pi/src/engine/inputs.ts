import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, defineEntry, LiveDoc, UserEntry } from "@earendil-works/pi-durable";
import type { Cursor, EntryRecord, HookApi, InputEntry, JsonObject, Page } from "@earendil-works/pi-durable";

import { totalsOf, userContent } from "@chia1104/motoko-core";
import type { InputApprovalRule, JsonObject as MetadataObject, StoredImage } from "@chia1104/motoko-core";

import { shownDetails } from "./calls.ts";
import type { ContextSession, SelectedContext } from "./extensions.ts";

export const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const STEER_ENTRY = "motoko.steer";

/** pi-durable's `pi.user` holds no data. */
const INPUT_ENTRY = "motoko.input";

/**
 * pi-durable's continue places no entry, so without this marker history could not tell where the failed run it carries
 * on ended and its own run began. It keeps the rule `continue` took, for the history, while the session's record keeps
 * it for the run with the tiers the continue carried on.
 */
export const ContinueEntry = defineEntry<{ submissionId: number; requiresApproval?: { add: string[] } }>(
  "motoko.continue",
);

/** Stands for the context an input was submitted with in its entry's list of whose context it holds. */
const SUBMITTED = "submit";

/** An input's own content: its images and text, without the contexts after it, which its entry's `data` lists. */
export function inputContent(data: JsonValue | undefined, content: UserMessage["content"]): UserMessage["content"] {
  const context = isObject(data) && Array.isArray(data.context) ? data.context.length : 0;
  return context === 0 || typeof content === "string" ? content : content.slice(0, -context);
}

/** The details an input's entry keeps for clients, from `submit`, or `undefined` for an entry that keeps none. */
export function detailsOf(data: JsonValue | undefined): JsonObject | undefined {
  const details = isObject(data) ? data.details : undefined;
  return isObject(details) ? details : undefined;
}

export const isInput = (entry: EntryRecord) =>
  (UserEntry.is(entry) || entry.kind === INPUT_ENTRY || entry.kind === STEER_ENTRY) &&
  entry.model?.[0]?.role === "user";

/** A boundary gives every input it places the same time. */
const placedAt = (entry: EntryRecord) => (entry.model?.[0] as UserMessage | undefined)?.timestamp;

/**
 * pi-durable places a steer at its tool round's post-tools boundary. It places every other input in one of three
 * places. The first is after a run's answer, by the generation that answered, whose reply asked for no tools. The
 * second is into a session no run holds, by no task. The last is where a run failed and hands what waits to the next
 * run, with `afterFailedRun: "continue"`. The entries alone miss one case of the last. A steer that waited for a round
 * whose boundary failed its run reads as joining it.
 */
export function joinsRun(
  entry: EntryRecord,
  previous: EntryRecord | undefined,
  reply: EntryRecord | undefined,
): "with" | "steer" | undefined {
  if (
    previous !== undefined &&
    isInput(previous) &&
    previous.byTaskId === entry.byTaskId &&
    placedAt(previous) === placedAt(entry)
  ) {
    return "with";
  }
  const [message] = reply?.model ?? [];
  const round = message?.role === "assistant" && message.stopReason === "toolUse";
  const placed = entry.byTaskId !== undefined && reply?.byTaskId === entry.byTaskId;
  return entry.kind === STEER_ENTRY && round && placed ? "steer" : undefined;
}

/** An input of the run going on, as `runInputs` reads it back. */
export interface RunInput {
  readonly entryId: number;
  /** Its user message's timestamp, by which `locateInputs` finds it. One boundary gives its inputs one time. */
  readonly at: number;
  /** Whether it joined the run after one of its tool rounds, as its `user` event's `steer` says. */
  readonly steer: boolean;
  /** What it was submitted with. */
  readonly metadata?: JsonObject;
}

/** An input of the run going on, with where `locateInputs` found its user message. */
export interface LocatedInput extends RunInput {
  /**
   * Its user message's position in the messages, or undefined when they do not hold it because it was compacted or a
   * hook dropped it.
   */
  readonly index: number | undefined;
}

/**
 * What an input's entry keeps of its `submit`: the app's metadata for its hooks, its details for clients, and the tiers
 * it gates in its run.
 */
interface InputData {
  readonly metadata?: JsonObject | undefined;
  readonly details?: JsonObject | undefined;
  readonly requiresApproval?: { add: string[] } | undefined;
}

/**
 * The entry an input is placed as. Its data holds what it was submitted with and, as `context`, whose context follows its
 * own content, in order: `SUBMITTED`, or an app extension's name.
 */
function inputEntry(
  steer: boolean,
  { metadata, details, requiresApproval }: InputData,
  context: readonly string[],
): InputEntry | undefined {
  const data =
    metadata === undefined && details === undefined && requiresApproval === undefined && context.length === 0
      ? undefined
      : {
          ...(metadata !== undefined && { metadata }),
          ...(details !== undefined && { details }),
          ...(requiresApproval !== undefined && { requiresApproval }),
          ...(context.length > 0 && { context: [...context] }),
        };
  if (steer) return { kind: STEER_ENTRY, ...(data !== undefined && { data }) };
  return data === undefined ? undefined : { kind: INPUT_ENTRY, data };
}

/**
 * What an input is admitted with: its content, its images then its text, followed by the context it was submitted with
 * and that of its session's app extensions, and its entry.
 */
export interface ResolvedInput {
  readonly content: UserMessage["content"];
  readonly entry: InputEntry | undefined;
}

export interface UnresolvedInput {
  readonly session: ContextSession;
  readonly text: string;
  readonly images?: readonly StoredImage[];
  /** The `context` it was submitted with, a text each. */
  readonly submitted?: readonly string[];
  readonly metadata?: MetadataObject;
  readonly details?: MetadataObject;
  readonly requiresApproval?: { add: string[] };
  readonly steer: boolean;
}

/** A session as the app's context reads it, with a JSON copy of its metadata, which the context cannot change. */
export function contextSession(id: string, metadata: JsonObject | undefined): ContextSession {
  // SAFETY: the runtime checked the metadata was a JSON object.
  return { id, ...(metadata !== undefined && { metadata: JSON.parse(JSON.stringify(metadata)) as MetadataObject }) };
}

/**
 * Runs each `context`, in order, and puts what they return after the input's own content and the context it was
 * submitted with, one text block each.
 */
export async function resolveInput(
  contexts: readonly SelectedContext[],
  { session, text, images = [], submitted = [], metadata, details, requiresApproval, steer }: UnresolvedInput,
): Promise<ResolvedInput> {
  const names = submitted.map(() => SUBMITTED);
  const kept = [...submitted];
  for (const { name, context } of contexts) {
    const resolved: unknown = await context({ session, text, ...(metadata !== undefined && { metadata }) });
    if (resolved === undefined || resolved === "") continue;
    if (typeof resolved !== "string") {
      throw new TypeError(`App extension \`${name}\`'s \`context\` returned ${typeof resolved}, not a string`);
    }
    names.push(name);
    kept.push(resolved);
  }
  return {
    content: userContent(text, images, kept),
    entry: inputEntry(steer, { metadata, details, requiresApproval }, names),
  };
}

export function metadataOf(entry: EntryRecord): JsonObject | undefined {
  const metadata = isObject(entry.data) ? entry.data.metadata : undefined;
  return isObject(metadata) ? metadata : undefined;
}

const PAGE = 200;

/** Every page of a pi-durable scan, in turn. */
export async function* pagesOf<T>(
  scan: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>,
): AsyncGenerator<readonly T[], void, undefined> {
  let cursor: Cursor | undefined;
  do {
    const { items, next } = await scan(cursor);
    yield items;
    cursor = next;
  } while (cursor !== undefined);
}

/**
 * The committed entries of the run going on, from `pi.live`'s `run.first`, with that first entry's id and the
 * submissions the run took, or `undefined` with no run going. For a continue, `run.first` belongs to the failed run it
 * carries on.
 */
async function runEntries(
  api: HookApi,
  context: Context,
): Promise<
  { readonly first: number; readonly inputs: readonly number[]; readonly entries: readonly EntryRecord[] } | undefined
> {
  const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
  const first = run?.first;
  if (first === undefined) return undefined;
  const entries: EntryRecord[] = [];
  const query = { minEntryId: first, order: "ascending" } as const;
  for await (const items of pagesOf((cursor) => api.entries(query, PAGE, cursor, context))) {
    entries.push(...items);
  }
  return { first, inputs: run!.inputs.map(Number), entries };
}

/**
 * The inputs of the run going on, in entry order, from `pi.live`'s `run.first`. For a continue, `run.first` belongs to
 * the failed run it carries on. It is for an app hook such as `beforeRequest`. It reads committed entries, so a run
 * resumed after a restart reads the same inputs. Empty with no run going.
 */
export async function runInputs(api: HookApi, context: Context): Promise<readonly RunInput[]> {
  const run = await runEntries(api, context);
  if (run === undefined) return [];
  const inputs: RunInput[] = [];
  let previous: EntryRecord | undefined;
  let reply: EntryRecord | undefined;
  let steered = false;
  for (const entry of run.entries) {
    const [message] = entry.model ?? [];
    if (isInput(entry) && message?.role === "user") {
      const joined = entry.id === run.first ? undefined : joinsRun(entry, previous, reply);
      steered = joined === "steer" || (joined === "with" && steered);
      const metadata = metadataOf(entry);
      inputs.push({
        entryId: entry.id,
        at: message.timestamp,
        steer: steered,
        ...(metadata !== undefined && { metadata }),
      });
    }
    if (AssistantEntry.is(entry)) reply = entry;
    previous = entry;
  }
  return inputs;
}

/** The rule an input's entry keeps, from `submit`, or `undefined` for an entry that keeps none. */
export function inputRuleOf(data: JsonValue | undefined): InputApprovalRule | undefined {
  const rule = isObject(data) ? data.requiresApproval : undefined;
  if (!isObject(rule) || !Array.isArray(rule.add)) return undefined;
  return { add: rule.add.filter((tier): tier is string => typeof tier === "string") };
}

/**
 * The approval rules of the run going on, which the approval gate adds to the session's rule: those `submit` kept with
 * each of its inputs, and `continued`, the session's record of a continue's, for a run that continue started. For a
 * continue, its inputs include the failed run's that it carries on.
 */
export async function runRules(
  api: HookApi,
  context: Context,
  continued: { readonly submissionId?: number; readonly add: readonly string[] } | undefined,
): Promise<InputApprovalRule[]> {
  const run = await runEntries(api, context);
  if (run === undefined) return [];
  const rules = run.entries.flatMap((entry) => {
    const rule = isInput(entry) ? inputRuleOf(entry.data) : undefined;
    return rule === undefined ? [] : [rule];
  });
  const started = continued?.submissionId !== undefined && run.inputs.includes(continued.submissionId);
  return started ? [...rules, { add: continued.add }] : rules;
}

/** What the run going on has done up to a call of its newest reply, which its limits are held against. */
export interface RunSoFar {
  /** How many calls the model made, that call included, without calls of the agent's own `answer`. */
  readonly calls: number;
  /** The model's replies, the newest included. */
  readonly replies: readonly AssistantMessage[];
  /** The child sessions that the calls of the replies before the newest made. */
  readonly children: readonly string[];
  /** What the tools of those calls reported as their own usage's cost. */
  readonly toolsCost: number;
}

/**
 * What the run going on has done up to the call `callId` of its newest reply. `answer` names the agent's own `answer`
 * tool. A run a `continue` started counts from its own start. It begins at the continue's entry or, for one that took
 * queued messages and so has none, at those: the inputs placed by no task, since a run's own tasks place the ones that
 * join it.
 */
export async function runUpTo(
  api: HookApi,
  context: Context,
  callId: string,
  answer: string | undefined,
): Promise<RunSoFar> {
  const { entries = [] } = (await runEntries(api, context)) ?? {};
  const start = entries.findLastIndex(
    (entry) => ContinueEntry.is(entry) || (isInput(entry) && entry.byTaskId === undefined),
  );
  const messages = entries.slice(start + 1).flatMap(({ model }) => model?.slice(0, 1) ?? []);
  const replies = messages.filter((message) => message.role === "assistant");
  const rounds = replies
    .filter(({ stopReason }) => stopReason === "toolUse")
    .map(({ content }) => content.filter((part) => part.type === "toolCall" && part.name !== answer));
  const newest = rounds.pop() ?? [];
  const index = newest.findIndex((part) => part.type === "toolCall" && part.id === callId);
  const results = messages
    .slice(
      0,
      messages.findLastIndex(({ role }) => role === "assistant"),
    )
    .filter((message) => message.role === "toolResult");
  return {
    calls: rounds.reduce((total, calls) => total + calls.length, index + 1),
    replies,
    children: results.flatMap(({ details }) =>
      (shownDetails(details).children ?? []).map(({ sessionId }) => sessionId),
    ),
    toolsCost: results.reduce((cost, { usage }) => (usage === undefined ? cost : cost + totalsOf(usage).cost), 0),
  };
}

/**
 * Where each of the run's inputs has its user message in `messages`, such as `beforeRequest`'s. An input's user
 * message is the user message with its time. It matches from the end, because the run's inputs are the newest user
 * messages, so it never takes an earlier run's message of the same time. Inputs that share a time take that time's
 * messages in entry order. The inputs come back in the order given.
 */
export function locateInputs(messages: readonly Message[], inputs: readonly RunInput[]): readonly LocatedInput[] {
  const located: LocatedInput[] = [];
  let end = messages.length;
  for (const input of inputs.toReversed()) {
    const index = messages.findLastIndex(
      (message, position) => position < end && message.role === "user" && message.timestamp === input.at,
    );
    if (index >= 0) end = index;
    located.push({ ...input, index: index >= 0 ? index : undefined });
  }
  return located.reverse();
}
