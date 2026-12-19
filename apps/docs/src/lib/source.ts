import { loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";

import { i18n } from "./i18n.ts";

// The pages leave out their Markdown, which fumadocs-mdx includes by default: `llms.ts` compiles it for the server
// routes alone, so no page the browser loads carries it.
const docs = defineDocs({ dir: "content/docs", docs: { postprocess: { includeProcessedMarkdown: false } } });

/** The pages' compiled content, which is all the browser loads of them: their frontmatter stays on the server. */
export const docsClient = docs.client();

// A page translated into a locale is `name.<locale>.mdx` beside its English `name.mdx`.
export const source = loader({
  i18n,
  source: docs.toFumadocsSource(),
  baseUrl: "/docs",
});
