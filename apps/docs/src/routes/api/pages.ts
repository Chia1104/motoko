import { createFileRoute } from "@tanstack/react-router";

import { docsIndex } from "../../lib/source.ts";

// Prerendered into a file at build time; the docs route downloads it in the browser to find a page and its sidebar.
export const Route = createFileRoute("/api/pages")({
  server: { handlers: { GET: async () => Response.json(await docsIndex()) } },
});
