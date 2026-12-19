import * as z from "zod";

import { defineDeferredTool } from "@chia1104/motoko-core";
import type { DeferredContext, ReplyAddress } from "@chia1104/motoko-core";

interface TeamPorts {
  readonly team: {
    submit(
      teammate: string,
      sessionId: string,
      input: { readonly text: string; readonly requestId: string; readonly replyTo: ReplyAddress },
    ): Promise<void>;
  };
}

export const askTeammate = defineDeferredTool({
  name: "ask_teammate",
  description: "Ask a teammate's agent a question; it answers when its own run ends.",
  tier: "read",
  parameters: z.object({ teammate: z.string(), sessionId: z.string(), question: z.string() }),
  timeoutMs: 60 * 60_000,
  async start({ teammate, sessionId, question }, { ports, requestId, replyTo }: DeferredContext<TeamPorts>) {
    await ports.team.submit(teammate, sessionId, { text: question, requestId, replyTo });
  },
});
