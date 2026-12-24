import type { Context } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  DocumentReader,
  Harness,
  JsonObject,
  ToolExecutionApi,
  Tx,
} from "@earendil-works/pi-durable";

import { changedState, stateReader } from "@chia1104/motoko-core";
import type { StateReader, StateRefused, StateUpdate, StoredState } from "@chia1104/motoko-core";

/** The states a session's tools keep, by name. */
export const StateDoc = defineDoc<{ states: JsonObject }>({
  kind: "runtime.state",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ states: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/**
 * The session's states from before a call's changes, set on the call's task in the commit that made them. A run of the
 * call after a crash reads these, so it finds none of its own changes, and makes its changes no more.
 */
const StateChangedDoc = defineDoc<{ before: JsonObject | null }>({
  kind: "runtime.state-changed",
  version: 1,
  scope: "task",
  initial: () => ({ before: null }),
  checkpointWhen: () => false,
});

type Reading = Pick<DocumentReader, "snapshot"> & Pick<ToolExecutionApi, "conversationId">;

const storedState = async (api: Reading, context: Context): Promise<StoredState | undefined> =>
  // SAFETY: the document holds what `changedState` gave, which is JSON.
  (await api.snapshot(StateDoc, api.conversationId, context))?.states as StoredState | undefined;

/** The session's states as a call's `execute` reads them, which a run of it before a crash may have changed already. */
export const callState = async (api: ToolExecutionApi, context: Context): Promise<StoredState | undefined> => {
  const before = (await api.snapshot(StateChangedDoc, api.taskId, context))?.before;
  // SAFETY: as above.
  return (before as StoredState | null | undefined) ?? storedState(api, context);
};

/** A session's states for its snapshot, or `undefined` for a session with none. */
export async function exportedState(harness: Harness, id: ConversationId, context: Context) {
  const states = (await harness.snapshot(StateDoc, id, context))?.states;
  // SAFETY: as above. A JSON copy, as a document is pi-durable's own.
  return states === undefined || Object.keys(states).length === 0
    ? undefined
    : (JSON.parse(JSON.stringify(states)) as StoredState);
}

/** Gives a session an import makes the states its snapshot holds. */
export async function importState(tx: Tx, id: ConversationId, states: StoredState): Promise<void> {
  (await tx.doc(StateDoc, id)).states = { ...states };
}

/** The states of the session `api` reads. */
export const sessionState = (api: Reading, context: Context, refused: StateRefused): StateReader =>
  stateReader(() => storedState(api, context), refused);

/**
 * Makes the changes of a call that ended well, in one commit, once for the call. pi-durable commits the call's result
 * by itself after it, so a crash in between runs a safe call again.
 */
export async function changeState(
  api: ToolExecutionApi,
  updates: readonly StateUpdate[],
  refused: StateRefused,
  context: Context,
): Promise<void> {
  await api.commit(async (tx) => {
    const made = await tx.doc(StateChangedDoc, api.taskId);
    if (made.before !== null) return;
    const doc = await tx.doc(StateDoc, api.conversationId);
    // SAFETY: as above, and pi-durable's JSON is core's.
    const changed = changedState(doc.states as StoredState, updates, refused);
    // A JSON copy, as the document's value is a proxy the commit changes.
    made.before = JSON.parse(JSON.stringify(doc.states)) as JsonObject;
    Object.assign(doc.states, changed);
  }, context);
}
