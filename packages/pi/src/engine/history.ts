import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { defineDoc, defineEntry } from "@earendil-works/pi-durable";
import type { EntryRecord, JsonObject, TypedEntryDraft } from "@earendil-works/pi-durable";

import { historyMessage, nothingSpent, storedChildren, storedImageOf } from "@chia1104/motoko-core";
import type { HistoryEntry, ResultPart, SubmissionOutcome } from "@chia1104/motoko-core";
import type { Spent, StoredImage } from "@chia1104/motoko-wire";

/**
 * An entry of a history an import carried, in place of the entries a run would have written. Its `data` is the entry,
 * but for what its `model` holds already: a reply's message, and a result's content. It is the history's own, so the
 * transcriber shows it as `historyEvents` does, and pi-durable reads its `model` as any entry's.
 */
export const HistoryRecord = defineEntry<JsonObject>("motoko.history");

/** The entry that holds a history entry, compactions but, which take pi-durable's own entry. */
export function recordOf(entry: HistoryEntry<StoredImage>): TypedEntryDraft<JsonObject> {
  const message = historyMessage(entry);
  const model = message === undefined ? {} : { model: [message] };
  switch (entry.type) {
    case "assistant":
      return { data: { type: entry.type }, ...model };
    case "result": {
      const { content: _content, ...rest } = entry;
      // SAFETY: a history entry is JSON, which a pi `JsonObject` holds.
      return { data: rest as unknown as JsonObject, ...model };
    }
    default:
      // SAFETY: a history entry is JSON, which a pi `JsonObject` holds.
      return { data: entry as unknown as JsonObject, ...model };
  }
}

/** The history entry a record holds. */
export function historyOfRecord(record: EntryRecord & { readonly data: JsonObject }): HistoryEntry<StoredImage> {
  const [message] = record.model ?? [];
  // SAFETY: `recordOf` wrote the data, a history entry but for what the record's `model` holds.
  const data = record.data as unknown as HistoryEntry<StoredImage>;
  if (data.type === "assistant") return { type: "assistant", message: message as AssistantMessage };
  if (data.type === "delegate") return { ...data, children: storedChildren(data) };
  if (data.type !== "result") return data;
  const content = (message as ToolResultMessage).content.map((part): ResultPart<StoredImage> =>
    part.type === "text" ? part : { type: "image", ...storedImageOf(part) },
  );
  return { ...data, content };
}

/**
 * What an import carried of a session but its history: what it spent in the runtime it came from, which its usage
 * counts on from, and the submissions it admitted there. A carried submission has an id of this runtime's, which is no
 * pi-durable submission's. They are a list, not a record by `requestId`, which a `requestId` of `__proto__` would break.
 */
export const ImportedDoc = defineDoc<{
  spent: Spent;
  submissions: { requestId: string; submissionId: string; title?: string; ask?: true; outcome: SubmissionOutcome }[];
}>({
  kind: "runtime.imported",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ spent: nothingSpent(), submissions: [] }),
  checkpointWhen: () => false,
});
