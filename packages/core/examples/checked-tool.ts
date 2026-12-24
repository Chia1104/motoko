import * as z from "zod";

import { defineTool } from "@chia1104/motoko-core";
import type { CheckContext, ToolContext } from "@chia1104/motoko-core";

interface Ports {
  readonly watchlist: { has(symbol: string): Promise<boolean>; add(symbol: string): Promise<void> };
  listed(symbol: string): Promise<boolean>;
}

const refuseUnlisted = async (symbol: string, ports: Ports) => {
  if (!(await ports.listed(symbol))) throw new Error(`No exchange lists ${symbol}`);
};

export const watch = defineTool({
  name: "watch",
  description: "Add a listing to the user's watchlist",
  tier: "write",
  // Adding a listing twice changes nothing.
  replay: "safe",
  parameters: z.object({ symbol: z.string() }),
  async check({ symbol }, { ports }: CheckContext<Ports>) {
    await refuseUnlisted(symbol, ports);
    return (await ports.watchlist.has(symbol)) ? { text: `${symbol} is on the watchlist already.` } : undefined;
  },
  async execute({ symbol }, { ports }: ToolContext<Ports>) {
    // The operator may have decided long after the check.
    await refuseUnlisted(symbol, ports);
    await ports.watchlist.add(symbol);
    return { text: `Added ${symbol} to the watchlist.` };
  },
});
