import { createFileRoute } from "@tanstack/react-router";

import { faviconSvg } from "../lib/favicon.ts";

// Prerendered into a file at build time, so the favicon is drawn from the same glyphs as the header's icon.
export const Route = createFileRoute("/icon.svg")({
  server: {
    handlers: {
      GET: () => new Response(faviconSvg(), { headers: { "content-type": "image/svg+xml" } }),
    },
  },
});
