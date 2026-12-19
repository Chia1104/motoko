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

type Page = InferPageType<typeof source>;

/** A docs page's Markdown is at its URL with `.md` added: `/docs/core` at `/docs/core.md`. */
export function markdownUrl(url: string): string {
  return `${url}.md`;
}

const SUMMARY =
  "Motoko is a portable, durable runtime for interactive AI agents. Each link below is a page's Markdown. A link " +
  "inside a page, such as `/docs/core/definitions`, has its Markdown at the same path with `.md` added.";

const docsLlms = llms(source, {
  // Fumadocs' own names and descriptions, but for the tree's root, which names the site and says how to read it.
  renderName: (node, { lang }) => {
    if (node === source.getPageTree(lang)) return "Motoko";

    return typeof node.name === "string" ? node.name : "";
  },
  renderDescription: (node, { lang }) => {
    if (node === source.getPageTree(lang)) return SUMMARY;
    if ("type" in node && node.type === "page") return source.getNodePage(node, lang)?.data.description ?? "";

    return "";
  },
  renderUrl: (node) => `${SITE_URL}${markdownUrl(node.url)}`,
  renderPage: async (page: Page) => {
    const entry = markdown.get(page.path);

    if (!entry) throw new Error(`No Markdown for the docs page at ${page.path}`);

    const body = await entry.getText("processed");

    return `# ${page.data.title}\n\n> ${page.data.description}\n\n${body}`;
  },
});

/** `/llms.txt`: every English page, by section, each linked to its Markdown. */
export function llmsIndex(): string {
  return docsLlms.index(DEFAULT_LOCALE);
}

/** The Markdown of the English page at a docs URL, or `undefined` when no page is there. */
export async function pageMarkdown(slugs: string[]): Promise<string | undefined> {
  const page = source.getPage(slugs, DEFAULT_LOCALE);

  return page && (await docsLlms.page(page));
}

/** A Markdown response, or 404 when no page is there. */
export function markdownResponse(text: string | undefined): Response {
  if (text === undefined) return new Response("Not found", { status: 404 });

  return new Response(text, { headers: { "content-type": "text/markdown; charset=utf-8" } });
}
