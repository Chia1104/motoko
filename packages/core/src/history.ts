import type { AssistantMessage, Message, ToolCall, UserMessage } from "@earendil-works/pi-ai";

import type {
  ChildSession,
  CompactionReason,
  Image,
  MotokoEvent,
  RunEndReason,
  StoredImage,
  ToolEndStatus,
} from "@chia1104/motoko-wire";

import { imageContentOf, sha256, storeImages } from "./images.ts";
import type { RuntimeImages } from "./images.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import type { StorageScope } from "./scope.ts";
import type { InputApprovalRule } from "./session.ts";
import { totalsOf } from "./usage.ts";

/**
 * An image the runtime a snapshot came from no longer held, as its app deleted it: its type, and the SHA-256 of its
 * bytes in hex. The runtime that imports it keeps a reference that names those bytes, so the model reads that an image
 * was there, as it did before the move.
 */
export interface MissingImage {
  readonly mimeType: Image["mimeType"];
  readonly missing: string;
}

/**
 * The id of a call, unique in its session, by which its events, its decision, its reply and its tool name it. A
 * provider gives the calls of one reply different ids, but some give the calls of every reply the same ones, so it is
 * the model's own id after the number `round`, which the runtime gives no other reply of the session. The messages the
 * model reads keep the model's id, `modelCallId`.
 */
export const uniqueCallId = (round: number, modelCallId: string): string => `${round}:${modelCallId}`;

/** The model's own id of the call that `uniqueCallId` made `toolCallId` for. */
export const modelCallId = (toolCallId: string): string => toolCallId.slice(toolCallId.indexOf(":") + 1);

/** An image as a snapshot carries it: by its bytes, or as one the runtime it came from no longer held. */
export type SnapshotImage = Image | MissingImage;

/**
 * One step of a session's history, as every runtime reads it: what the model read and what its stream showed, without
 * how the runtime that ran it worked. `I` is how it holds an image: as a snapshot carries it, or as a runtime keeps it,
 * by reference with an image store. A `toolCallId` is the call's unique id where a runtime keeps the entry, and the
 * model's own id in a snapshot, where it names the call of the newest reply before it: a runtime that imports the entry
 * numbers its replies anew.
 */
export type HistoryEntry<I extends StoredImage | MissingImage = SnapshotImage> =
  | {
      readonly type: "user";
      readonly text: string;
      /** The images submitted with the text, which the model reads before it. */
      readonly images?: readonly I[];
      readonly at: number;
      /**
       * How it joined the run going on: with the input the run started at, or after one of the run's tool rounds, as a
       * steer. Absent for the input a run started at.
       */
      readonly joined?: "start" | "round";
      /** The app's, from `submit`. */
      readonly metadata?: JsonObject;
      /** The app's view model of the input for clients, from `submit`, which its `user` event carries. */
      readonly details?: JsonObject;
      /** The tiers the input gated in its run, from `submit`, which its stream does not show. */
      readonly requiresApproval?: InputApprovalRule;
      /**
       * What the runtime kept with the input for the model, which the model reads after it and its stream does not
       * show, a text each: the `context` from `submit`, then, on motoko-pi, that of its app extensions.
       */
      readonly context?: readonly string[];
    }
  /** A run started on the context as it was, by `continue`. */
  | {
      readonly type: "continue";
      readonly at: number;
      /**
       * The reply the runtime gave the model in place of a request, as the continue found the session answered: on
       * motoko-pi, the answer of a round of the agent's `answer`, which every later request reads and the stream does
       * not show.
       */
      readonly answered?: AssistantMessage;
      /** The tiers the continue gated in its run besides those it carried on, from `continue`. */
      readonly requiresApproval?: InputApprovalRule;
    }
  /** A reply of the model, as pi-ai returned it. */
  | { readonly type: "assistant"; readonly message: AssistantMessage }
  /** A call waited for an operator's decision, with the arguments it runs with once approved. */
  | {
      readonly type: "approval";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly tier: string;
      readonly args: ToolCall["arguments"];
    }
  /** A decision on a call: an operator's, or, with `auto`, the app's `autoApprove`, which no question came before. */
  | {
      readonly type: "decision";
      readonly toolCallId: string;
      readonly approved: boolean;
      readonly comment?: string;
      readonly auto?: true;
    }
  /** A delegate's call made its child sessions, in the order of its tasks. */
  | { readonly type: "delegate"; readonly toolCallId: string; readonly children: readonly ChildSession[] }
  /** How a call ended, and the text and images the model read for it, in order. */
  | {
      readonly type: "result";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly status: ToolEndStatus;
      readonly content: readonly ResultPart<I>[];
      readonly details?: JsonValue;
      readonly at: number;
    }
  /**
   * A summary took the place of the entries before `firstKept`, the index in the history of the first entry the model
   * still read after it.
   */
  | {
      readonly type: "compaction";
      readonly summary: string;
      readonly firstKept: number;
      readonly reason: CompactionReason;
      readonly at: number;
    }
  | {
      readonly type: "end";
      readonly reason: RunEndReason;
      readonly code?: string;
      readonly error?: string;
      readonly at: number;
    };

/** A part of what the model read for a call: text, or an image. */
export type ResultPart<I extends StoredImage | MissingImage = SnapshotImage> =
  | { readonly type: "text"; readonly text: string }
  | ({ readonly type: "image" } & I);

// ─── What the model reads ─────────────────────────────────────────────────────

/**
 * An input as a user message's content: its images, then its text, then its context, a text block each. An input of
 * text alone, with no context, is that text.
 */
export function userContent(
  text: string,
  images: readonly StoredImage[],
  context: readonly string[],
): UserMessage["content"] {
  if (images.length === 0 && context.length === 0) return text;
  // A provider may refuse an empty text block, so an input of images alone has none.
  return [
    ...images.map(imageContentOf),
    ...(text === "" ? [] : [{ type: "text" as const, text }]),
    ...context.map((each) => ({ type: "text" as const, text: each })),
  ];
}

/**
 * The message an entry a runtime keeps holds for the model, or `undefined` for one that holds none. A reply that
 * failed or was cut off holds its message, which `entryMessages` leaves out.
 */
export function historyMessage(entry: HistoryEntry<StoredImage>): Message | undefined {
  switch (entry.type) {
    case "user":
      return {
        role: "user",
        content: userContent(entry.text, entry.images ?? [], entry.context ?? []),
        timestamp: entry.at,
      };
    case "continue":
      return entry.answered;
    case "assistant":
      return entry.message;
    case "result":
      return {
        role: "toolResult",
        toolCallId: modelCallId(entry.toolCallId),
        toolName: entry.toolName,
        content: entry.content.map((part) => (part.type === "text" ? part : imageContentOf(part))),
        isError: entry.status !== "ok",
        timestamp: entry.at,
      };
    default:
      return undefined;
  }
}

/**
 * The messages the model reads of a history entry: its message, but none for a reply that failed or was cut off, and
 * none for an entry that holds none. A runtime whose log holds history entries reads its model's context with it.
 */
export function entryMessages(entry: HistoryEntry<StoredImage>): Message[] {
  const message = historyMessage(entry);
  if (message === undefined) return [];
  // A failed or cut-off reply may hold calls that never ended, which no provider takes back.
  return message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")
    ? []
    : [message];
}

// ─── What the stream shows ────────────────────────────────────────────────────

const clip = (text: string, max = 500) => (text.length > max ? `${text.slice(0, max)}…` : text);

const callsOf = (message: AssistantMessage): ToolCall[] =>
  message.stopReason === "toolUse" ? message.content.filter((part): part is ToolCall => part.type === "toolCall") : [];

/** The text of a call's result, its text parts on lines of their own. */
const resultText = (content: readonly ResultPart<StoredImage | MissingImage>[]) =>
  content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

/**
 * The events an entry a runtime keeps shows a session's stream, as any runtime shows them. `id` is the number of the
 * entry that holds it, which its message goes by, and `round` the number a reply's calls go by, for a runtime that does
 * not number a reply by its entry. `describe` gives a tool of the session's agent its label and tier.
 */
export function historyEvents(
  entry: HistoryEntry<StoredImage>,
  id: number,
  describe: (toolName: string) => { readonly label: string; readonly tier: string },
  round = id,
): MotokoEvent[] {
  const messageId = String(id);
  switch (entry.type) {
    case "user":
      return [
        ...(entry.joined === undefined ? [{ type: "run:start" } as const] : []),
        {
          type: "user",
          messageId,
          text: entry.text,
          ...(entry.images !== undefined && { images: [...entry.images] }),
          ...(entry.details !== undefined && { details: entry.details }),
          at: entry.at,
          ...(entry.joined === "round" && { steer: true as const }),
        },
      ];
    case "continue":
      return [{ type: "run:start" }];
    case "assistant": {
      const { message } = entry;
      let text = "";
      let thinking = "";
      for (const part of message.content) {
        if (part.type === "text") text += part.text;
        else if (part.type === "thinking") thinking += part.thinking;
      }
      return [
        {
          type: "assistant:end",
          messageId,
          text,
          ...(thinking.length > 0 && { thinking }),
          stopReason: message.stopReason,
          ...(message.errorMessage !== undefined && { error: clip(message.errorMessage) }),
          usage: totalsOf(message.usage),
          at: message.timestamp,
        },
        ...callsOf(message).map((call): MotokoEvent => {
          const { label, tier } = describe(call.name);
          const toolCallId = uniqueCallId(round, call.id);
          return { type: "tool:start", toolCallId, toolName: call.name, label, tier, args: call.arguments };
        }),
      ];
    }
    case "approval":
      return [
        {
          type: "approval:request",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          tier: entry.tier,
          args: entry.args,
        },
      ];
    case "decision":
      return [
        {
          type: "approval:resolved",
          toolCallId: entry.toolCallId,
          approved: entry.approved,
          ...(entry.comment !== undefined && { comment: entry.comment }),
          ...(entry.auto === true && { auto: true as const }),
        },
      ];
    case "delegate":
      return [
        {
          type: "tool:update",
          toolCallId: entry.toolCallId,
          children: entry.children.map(({ key, sessionId, agent }) => ({ key, sessionId, agent })),
        },
      ];
    case "result":
      return [
        {
          type: "tool:end",
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          status: entry.status,
          ...(entry.status === "error" && { error: clip(resultText(entry.content)) }),
          ...(entry.details !== undefined && { details: entry.details }),
        },
      ];
    case "compaction":
      return [{ type: "session:compacted", messageId, summary: entry.summary, at: entry.at }];
    case "end":
      return [
        {
          type: "run:end",
          reason: entry.reason,
          ...(entry.code !== undefined && { code: entry.code }),
          ...(entry.error !== undefined && { error: entry.error }),
        },
      ];
  }
}

// ─── Moving a history ─────────────────────────────────────────────────────────

/**
 * For each place in `history`, the approval rule a `continue` there carries on: the tiers the run before it gated
 * through its inputs, with those the `continue` that started that run carried on or added, or `undefined` for none. The
 * list has one place more than the history, for a `continue` after its last entry. A history keeps a rule with each
 * input and `continue` alone, so a runtime that imports one works out with it what each of its continues carried on.
 */
export function carriedRules<I extends StoredImage | MissingImage>(
  history: readonly HistoryEntry<I>[],
): (InputApprovalRule | undefined)[] {
  const carried: (InputApprovalRule | undefined)[] = [];
  let tiers = new Set<string>();
  const ruleOf = () => (tiers.size === 0 ? undefined : { add: [...tiers] });
  for (const entry of history) {
    carried.push(ruleOf());
    if (entry.type !== "user" && entry.type !== "continue") continue;
    // An input a run starts at starts the run's tiers; a `continue` keeps those of the run it carries on.
    if (entry.type === "user" && entry.joined === undefined) tiers = new Set();
    for (const tier of entry.requiresApproval?.add ?? []) tiers.add(tier);
  }
  carried.push(ruleOf());
  return carried;
}

/** The entry with the id of the call it names, if it names one, as `convert` gives it. */
export const withCallId = <I extends StoredImage | MissingImage>(
  entry: HistoryEntry<I>,
  convert: (toolCallId: string) => string,
): HistoryEntry<I> => ("toolCallId" in entry ? { ...entry, toolCallId: convert(entry.toolCallId) } : entry);

/**
 * A history with the child sessions it names by the ids `ids` maps them to, as a runtime that imports it gives its
 * sessions ids of its own. A history names a child only in its delegate's entry. A call's details are its tool's, and
 * stay as they are whatever they hold.
 */
export function withChildren<I extends StoredImage | MissingImage>(
  history: readonly HistoryEntry<I>[],
  ids: ReadonlyMap<string, string>,
): HistoryEntry<I>[] {
  return history.map((entry) =>
    entry.type === "delegate"
      ? {
          ...entry,
          children: entry.children.map((child) => ({
            ...child,
            sessionId: ids.get(child.sessionId) ?? child.sessionId,
          })),
        }
      : entry,
  );
}

/** A history with its images, in order, as `convert` gives back all of them at once. */
async function withImages<A extends StoredImage | MissingImage, B extends StoredImage | MissingImage>(
  history: readonly HistoryEntry<A>[],
  convert: (images: readonly A[]) => Promise<readonly B[]>,
): Promise<HistoryEntry<B>[]> {
  const images = history.flatMap((entry): A[] => {
    if (entry.type === "user") return [...(entry.images ?? [])];
    if (entry.type !== "result") return [];
    return entry.content.flatMap((part) => {
      if (part.type !== "image") return [];
      const { type: _type, ...image } = part;
      // SAFETY: an image part is its image with its type besides.
      return [image as unknown as A];
    });
  });
  const converted = images.length === 0 ? [] : await convert(images);
  let next = 0;
  const take = () => converted[next++]!;
  return history.map((entry): HistoryEntry<B> => {
    switch (entry.type) {
      case "user": {
        const { images: own, ...rest } = entry;
        return own === undefined ? rest : { ...rest, images: own.map(take) };
      }
      case "result":
        return {
          ...entry,
          content: entry.content.map((part) => (part.type === "text" ? part : { type: "image", ...take() })),
        };
      default:
        return entry;
    }
  });
}

/**
 * A runtime's history as a snapshot carries it: each image by its bytes, or as missing when the image store no longer
 * holds the object its reference names. A read that fails rejects with `ImageStoreError`, so an export gives no image
 * up for a store that is down.
 */
export function snapshotHistory(
  images: RuntimeImages | undefined,
  scope: StorageScope,
  history: readonly HistoryEntry<StoredImage>[],
): Promise<HistoryEntry[]> {
  return withImages(history, async (stored) => {
    const carried: SnapshotImage[] = [];
    for (const image of stored) {
      if ("data" in image) {
        carried.push(image);
        continue;
      }
      const data = await images?.reader.read(scope, image.ref);
      const missing = image.ref.slice(image.ref.indexOf("/") + 1);
      carried.push(data !== undefined ? { mimeType: image.mimeType, data } : { mimeType: image.mimeType, missing });
    }
    return carried;
  });
}

/**
 * A snapshot's history as a runtime keeps it for the session `owner`: its images' bytes in the image store, or in the
 * history itself for a runtime without one, and a missing image as a reference that names its bytes, which no object
 * holds, so the model reads that an image was there.
 */
export function storedHistory(
  images: RuntimeImages | undefined,
  scope: StorageScope,
  owner: string,
  history: readonly HistoryEntry[],
): Promise<HistoryEntry<StoredImage>[]> {
  return withImages(history, async (carried) => {
    const held = carried.filter((image): image is Image => "data" in image);
    const stored = images === undefined || held.length === 0 ? held : await storeImages(images, scope, owner, held);
    const ownerKey = carried.length > held.length ? await sha256(owner) : "";
    let next = 0;
    return carried.map((image): StoredImage =>
      "data" in image ? stored[next++]! : { mimeType: image.mimeType, ref: `${ownerKey}/${image.missing}` },
    );
  });
}
