import { createFileRoute } from "@tanstack/react-router";

import { serveLlms } from "../lib/llms.ts";

// Prerendered into a file at build time: the index agents read first, linking every page's Markdown.
export const Route = createFileRoute("/llms.txt")({ server: { handlers: { GET: serveLlms } } });
