import { createFileRoute } from "@tanstack/react-router";

import { markdownResponse, pageMarkdown } from "../../lib/llms.ts";

// A page's Markdown at its URL with `.md` added, prerendered into a file.
export const Route = createFileRoute("/docs/{$}.md")({
  server: {
    handlers: {
      GET: async ({ params }) => markdownResponse(await pageMarkdown(params._splat?.split("/").filter(Boolean) ?? [])),
    },
  },
});
