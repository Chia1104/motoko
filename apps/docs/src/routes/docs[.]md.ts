import { createFileRoute } from "@tanstack/react-router";

import { markdownResponse, pageMarkdown } from "../lib/llms.ts";

// The introduction's Markdown; every other page's is at `/docs/{$}.md`. Both are prerendered into files.
export const Route = createFileRoute("/docs.md")({
  server: { handlers: { GET: async () => markdownResponse(await pageMarkdown([])) } },
});
