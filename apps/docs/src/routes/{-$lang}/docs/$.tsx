import { createFileRoute, notFound } from "@tanstack/react-router";
import { DocsLayout } from "fumadocs-ui/layouts/spacious";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/spacious/page";
import { Suspense, use } from "react";

import { useMDXComponents } from "../../../components/mdx.tsx";
import { translators, useLocale } from "../../../lib/i18n.ts";
import { baseOptions } from "../../../lib/layout.tsx";
import { DEFAULT_LOCALE, localeOf } from "../../../lib/locale.ts";
import { docsClient, source } from "../../../lib/source.ts";

// The loader runs in the browser on client-side navigation, so it reads the source there rather than through a
// server function: the Worker answers no navigation, and the prerender runs on workerd, where a static server
// function cannot write its results to files.
export const Route = createFileRoute("/{-$lang}/docs/$")({
  // A path ending in `.md` is a page's Markdown, which `/docs/{$}.md` serves; this route would match it first.
  params: { parse: (params) => (params._splat?.endsWith(".md") ? false : params) },
  component: Page,
  loader: async ({ params }) => {
    const locale = localeOf(params.lang);

    if (!locale) throw notFound();

    const page = source.getPage(params._splat?.split("/").filter(Boolean) ?? [], locale);

    if (!page) throw notFound();

    await docsClient.getPage(page.path)?.preload();

    return {
      path: page.path,
      title: page.data.title,
      description: page.data.description,
    };
  },
  head: ({ loaderData, params }) => {
    const { t } = translators[localeOf(params.lang) ?? DEFAULT_LOCALE];

    if (!loaderData) return { meta: [] };

    const title = t("meta.page-title", { title: loaderData.title });
    const description = loaderData.description ?? "";

    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
    };
  },
});

function Content({ path, title, description }: { path: string; title: string; description?: string }) {
  const page = docsClient.getPage(path);

  if (!page) throw new Error(`No docs page at ${path}`);

  const { toc } = use(page.load());
  const MDX = page.body;

  return (
    <DocsPage toc={toc}>
      <DocsTitle>{title}</DocsTitle>
      <DocsDescription>{description}</DocsDescription>
      <DocsBody>
        <MDX components={useMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
}

function Page() {
  const data = Route.useLoaderData();
  const locale = useLocale();

  return (
    <DocsLayout {...baseOptions(locale)} tree={source.getPageTree(locale)}>
      <Suspense>
        <Content {...data} />
      </Suspense>
    </DocsLayout>
  );
}
