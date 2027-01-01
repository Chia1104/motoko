import type { InferPageType } from "fumadocs-core/source";
import { llms } from "fumadocs-core/source/llms";
import { defineCollections } from "fumadocs-mdx/macro";

import { SITE_URL } from "./links.ts";
import { DEFAULT_LOCALE } from "./locale.ts";
import { source } from "./source.ts";

// The pages again, compiled with their Markdown for agents. Only the server routes import this module, so the Markdown
// stays out of the pages the browser loads. English is the spec the translations follow, so only it is compiled.
const markdown = defineCollections({
  type: "doc",
  dir: "content/docs",
  files: ["**/*.mdx", "!**/*.*.mdx"],
  async: true,
  postprocess: { includeProcessedMarkdown: true },
});

const SUMMARY =
  "Motoko is a portable, durable runtime for interactive AI agents. Each link below is a page's Markdown. A link " +
  "inside a page, such as `/docs/core/definitions`, has its Markdown at the same path with `.md` added.";

const docsLlms = llms(source, {
  // The sidebar's categories share the URL `/docs`, so none has a file of its own for the index to link.
  section: () => false,
  // Fumadocs' own names and descriptions, but for the tree's root, which names the site and says how to read it.
  renderName: (node, { lang }) => {
    if (node === source.getPageTree(lang)) return "Motoko";

    return typeof node.name === "string" ? node.name : "";
  },
  renderDescription: (node, { lang }) => {
    if (node === source.getPageTree(lang)) return SUMMARY;
    if ("type" in node && node.type === "page") return source.getNodePage(node, lang)?.data.description ?? "";
    if ("type" in node && node.type === "folder") return source.getNodeMeta(node, lang)?.data.description ?? "";

    return "";
  },
  renderUrl: (node) => `${SITE_URL}${node.url}`,
  renderPage: async (page: InferPageType<typeof source>) => {
    const entry = markdown.get(page.path);

    if (!entry) throw new Error(`No Markdown for the docs page at ${page.path}`);

    const body = await entry.getText("processed");

    return `# ${page.data.title}\n\n> ${page.data.description}\n\n${body}`;
  },
});

/**
 * Serves `/llms.txt`, every English page by section, and a page's Markdown at its URL with `.md` added: `/docs/core` at
 * `/docs/core.md`.
 */
export async function serveLlms({ request }: { request: Request }): Promise<Response> {
  // The prerender asks for every path with a trailing slash.
  const path = new URL(request.url).pathname.replace(/\/$/, "");

  return (await docsLlms.serve(path, DEFAULT_LOCALE)) ?? new Response("Not found", { status: 404 });
}
