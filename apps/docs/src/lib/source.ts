import { createIsomorphicFn } from "@tanstack/react-start";
import { loader } from "fumadocs-core/source";
import type { SerializedPageTree } from "fumadocs-core/source/client";
import { defineDocs } from "fumadocs-mdx/macro";
import { Bot, Puzzle, Server } from "lucide-react";
import { createElement } from "react";

import { i18n } from "./i18n.ts";
import { Locale } from "./locale.ts";

// The pages leave out their Markdown, which fumadocs-mdx includes by default: `llms.ts` compiles it for the server
// routes alone, so no page the browser loads carries it.
const docs = defineDocs({ dir: "content/docs", docs: { postprocess: { includeProcessedMarkdown: false } } });

/** The pages' compiled content, which is all the browser loads of them: their frontmatter stays on the server. */
export const docsClient = docs.client();

// The icons a `meta.json` may name, which the sidebar's categories show. Fumadocs' own plugin for them would bring every
// Lucide icon into the browser's bundle.
const icons = { Bot, Puzzle, Server };

// A page translated into a locale is `name.<locale>.mdx` beside its English `name.mdx`.
export const source = loader({
  i18n,
  source: docs.toFumadocsSource(),
  baseUrl: "/docs",
  icon: (name) => {
    if (name === undefined) return undefined;
    if (!(name in icons)) throw new Error(`No icon named ${name} in source.ts`);

    return createElement(icons[name as keyof typeof icons]);
  },
});

/** What the docs route shows of a page besides its content: its path in the collection and its frontmatter. */
interface DocsPage {
  readonly path: string;
  readonly title: string;
  readonly description?: string;
}

/** Each locale's sidebar, and its pages by their slugs joined with `/` (`""` for the introduction). */
export type DocsIndex = Record<Locale, { readonly tree: SerializedPageTree; readonly pages: Record<string, DocsPage> }>;

async function indexOf(locale: Locale): Promise<DocsIndex[Locale]> {
  const pages: Record<string, DocsPage> = {};

  for (const { slugs, path, data } of source.getPages(locale)) {
    pages[slugs.join("/")] = { path, title: data.title, description: data.description };
  }

  return { tree: await source.serializePageTree(source.getPageTree(locale)), pages };
}

let fetched: Promise<DocsIndex> | undefined;

/**
 * Every page and sidebar of the docs. The server reads them from the collection; the browser, which fumadocs-mdx
 * gives the pages' content alone, downloads them once from `/api/pages`, which the build prerenders into a file.
 */
export const docsIndex = createIsomorphicFn()
  .server(async (): Promise<DocsIndex> => {
    const entries = await Promise.all(Object.values(Locale).map(async (locale) => [locale, await indexOf(locale)]));

    return Object.fromEntries(entries) as DocsIndex;
  })
  .client((): Promise<DocsIndex> => {
    fetched ??= fetch("/api/pages")
      .then(async (response) => {
        if (!response.ok) throw new Error(`/api/pages answered ${String(response.status)}`);

        return (await response.json()) as DocsIndex;
      })
      .catch((error: unknown) => {
        // The next navigation asks again rather than failing on a download that failed once.
        fetched = undefined;
        throw error;
      });

    return fetched;
  });
