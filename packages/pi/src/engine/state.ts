import type { Context } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import type { DocumentReader, JsonObject, ToolExecutionApi } from "@earendil-works/pi-durable";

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

/** Set on a call's task in the commit that made its changes, so a run of the call after a crash makes them no more. */
const StateChangedDoc = defineDoc<{ changed: boolean }>({
  kind: "runtime.state-changed",
  version: 1,
  scope: "task",
  initial: () => ({ changed: false }),
  checkpointWhen: () => false,
});

type Reading = Pick<DocumentReader, "snapshot"> & Pick<ToolExecutionApi, "conversationId">;

export const storedState = async (api: Reading, context: Context): Promise<StoredState | undefined> =>
  // SAFETY: the document holds what `changedState` gave, which is JSON.
  (await api.snapshot(StateDoc, api.conversationId, context))?.states as StoredState | undefined;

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
  if (updates.length === 0) return;
  await api.commit(async (tx) => {
    const made = await tx.doc(StateChangedDoc, api.taskId);
    if (made.changed) return;
    const doc = await tx.doc(StateDoc, api.conversationId);
    // SAFETY: as above, and pi-durable's JSON is core's.
    Object.assign(doc.states, changedState(doc.states as StoredState, updates, refused));
    made.changed = true;
  }, context);
}
