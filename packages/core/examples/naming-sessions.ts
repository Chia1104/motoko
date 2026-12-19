import type { MotokoInstance } from "@chia1104/motoko-core";
import { titleOf } from "@chia1104/motoko-wire";

/** The app's own summary of a message, for example from a small model of its own. Not Motoko's. */
declare function summarize(text: string): Promise<string>;

export async function startNamed(instance: MotokoInstance, id: string): Promise<void> {
  const session = instance.session(id);
  const text = "Which of my notes mention the Q3 launch, and what did we decide on pricing?";
  await session.submit({ text, requestId: crypto.randomUUID() });
  // The list shows the start of `text` until then. titleOf fits the summary on one line.
  const name = titleOf(await summarize(text));
  const listed = (await instance.listSessions()).find((info) => info.id === id);
  // A name the user gave in the meantime stands.
  if (name !== undefined && listed?.title === titleOf(text)) await session.rename(name);
}
