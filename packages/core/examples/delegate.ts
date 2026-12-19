import * as z from "zod";

import { defineAgent, defineDelegate, defineTool } from "@chia1104/motoko-core";
import type { ToolContext } from "@chia1104/motoko-core";

interface NotesPorts {
  readonly notes: Map<string, string>;
}

const readNote = defineTool({
  name: "read_note",
  description: "Read a note by its key",
  tier: "read",
  replay: "safe",
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<NotesPorts>) {
    return { text: ports.notes.get(key) ?? "(no such note)" };
  },
});

const deleteNote = defineTool({
  name: "delete_note",
  description: "Delete a note",
  tier: "destructive",
  parameters: z.object({ key: z.string() }),
  async execute({ key }, { ports }: ToolContext<NotesPorts>) {
    return { text: ports.notes.delete(key) ? `Deleted ${key}.` : `No note ${key}.` };
  },
});

const researcher = defineAgent<NotesPorts>({
  kind: "researcher",
  instructions: "You find what the user's notes say about a topic, and answer in one paragraph.",
  tools: [readNote],
  model: { provider: "anthropic", modelId: "claude-haiku-5" }, // absent: the parent session's model
});

const research = defineDelegate({
  name: "research",
  description: "Hand a research task to the researcher. It sees only the task you write.",
  tier: "read",
  agent: researcher,
});

export const notesAgent = defineAgent<NotesPorts>({
  kind: "notes",
  instructions: "You manage the user's notes.",
  tools: [readNote, deleteNote, research],
});
