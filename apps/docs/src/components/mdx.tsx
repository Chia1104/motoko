import { File, Files, Folder } from "fumadocs-ui/components/files";
import { Step, Steps } from "fumadocs-ui/components/steps";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import { TypeTable } from "fumadocs-ui/components/type-table";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";
import type { AnchorHTMLAttributes, ComponentProps } from "react";

import { localePath, useLocale } from "../lib/i18n.ts";

const { a: Anchor, Card: DocsCard } = defaultMdxComponents;

/**
 * A link into the docs, in the locale of the page on screen, so a translated page keeps the English page's links. Links
 * in markdown, cards and type tables all go through it.
 */
function useLocalHref(href: string | undefined): string | undefined {
  const locale = useLocale();

  return href?.startsWith("/docs") ? localePath(locale, href) : href;
}

function LocalAnchor({ href, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <Anchor href={useLocalHref(href)} {...props} />;
}

function LocalCard({ href, ...props }: ComponentProps<typeof DocsCard>) {
  return <DocsCard href={useLocalHref(href)} {...props} />;
}

function LocalTypeTable({ type, ...props }: ComponentProps<typeof TypeTable>) {
  const locale = useLocale();
  const local = Object.fromEntries(
    Object.entries(type).map(([name, node]) => [
      name,
      node.typeDescriptionLink?.startsWith("/docs")
        ? { ...node, typeDescriptionLink: localePath(locale, node.typeDescriptionLink) }
        : node,
    ]),
  );

  return <TypeTable type={local} {...props} />;
}

export function useMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    a: LocalAnchor,
    Card: LocalCard,
    File,
    Files,
    Folder,
    Step,
    Steps,
    Tab,
    Tabs,
    TypeTable: LocalTypeTable,
    ...components,
  } satisfies MDXComponents;
}
