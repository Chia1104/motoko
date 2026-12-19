import { createFileRoute } from "@tanstack/react-router";

import { llmsIndex } from "../lib/llms.ts";

// Prerendered into a file at build time: the index agents read first, linking every page's Markdown.
export const Route = createFileRoute("/llms.txt")({
  server: {
    handlers: {
      GET: () => new Response(llmsIndex(), { headers: { "content-type": "text/plain; charset=utf-8" } }),
    },
  },
});
