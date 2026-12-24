import * as z from "zod";

import { defineAgent, defineState, defineTool } from "@chia1104/motoko-core";
import type { AutoApprove, ToolContext } from "@chia1104/motoko-core";

interface Ports {
  search(query: string): Promise<readonly { url: string; title: string }[]>;
  read(url: string): Promise<string>;
}

/** The pages this session's own searches found. */
const FoundPages = defineState({
  name: "found_pages",
  schema: z.object({ urls: z.array(z.string()) }),
  initial: { urls: [] },
});

const webSearch = defineTool({
  name: "web_search",
  description: "Search the web",
  tier: "read",
  replay: "safe",
  parameters: z.object({ query: z.string() }),
  async execute({ query }, { ports, state }: ToolContext<Ports>) {
    const pages = await ports.search(query);
    state.update(FoundPages, ({ urls }) => ({ urls: [...new Set([...urls, ...pages.map(({ url }) => url)])] }));
    return { text: pages.map(({ url, title }) => `${title}: ${url}`).join("\n") };
  },
});

const readPage = defineTool({
  name: "read_page",
  description: "Read a web page",
  tier: "network",
  replay: "safe",
  parameters: z.object({ url: z.string() }),
  async execute({ url }, { ports }: ToolContext<Ports>) {
    return { text: await ports.read(url) };
  },
});

export const researcher = defineAgent<Ports>({
  kind: "researcher",
  instructions: "You research questions on the web.",
  tools: [webSearch, readPage],
  policy: { requiresApproval: ["network"] },
});

/** For the runtime: a page the session's own searches found is read unasked. */
export const autoApprove: AutoApprove = async ({ toolName, args, state }) =>
  toolName === "read_page" && (await state.get(FoundPages)).urls.includes(String(args.url));
