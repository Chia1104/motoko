import { createFileRoute } from "@tanstack/react-router";

import { serveLlms } from "../../lib/llms.ts";

// A page's Markdown at its URL with `.md` added, prerendered into a file.
export const Route = createFileRoute("/docs/{$}.md")({ server: { handlers: { GET: serveLlms } } });
