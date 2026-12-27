import { createFileRoute } from "@tanstack/react-router";

import { serveLlms } from "../lib/llms.ts";

// The introduction's Markdown; every other page's is at `/docs/{$}.md`. Both are prerendered into files.
export const Route = createFileRoute("/docs.md")({ server: { handlers: { GET: serveLlms } } });
