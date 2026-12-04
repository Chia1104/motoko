import { Link, createFileRoute, notFound } from "@tanstack/react-router";
import { HomeLayout } from "fumadocs-ui/layouts/home";
import { useTranslation } from "react-i18next";

import { GlyphStage } from "../../components/ascii/glyph-stage.tsx";
import { PortraitField } from "../../components/ascii/portrait-field.tsx";
import { button } from "../../components/button.ts";
import { Panel, Sheet } from "../../components/sheet.tsx";
import { SiteFooter } from "../../components/site-footer.tsx";
import { translators, useLocale } from "../../lib/i18n.ts";
import { baseOptions } from "../../lib/layout.tsx";
import { GITHUB_URL } from "../../lib/links.ts";
import { DEFAULT_LOCALE, langParam, localeOf } from "../../lib/locale.ts";

/** The packages in the order the docs list them; each cell links to its docs. */
const PACKAGES = ["core", "pi", "node", "cloudflare", "client", "wire", "store-postgres", "store-mysql"] as const;

export const Route = createFileRoute("/{-$lang}/")({
  beforeLoad: ({ params }) => {
    if (!localeOf(params.lang)) throw notFound();
  },
  head: ({ params }) => {
    const { t } = translators[localeOf(params.lang) ?? DEFAULT_LOCALE];

    return {
      meta: [
        { title: t("meta.title") },
        { name: "description", content: t("meta.description") },
        { property: "og:title", content: t("meta.title") },
        { property: "og:description", content: t("meta.description") },
      ],
    };
  },
  component: Home,
});

function Home() {
  const { t } = useTranslation();
  const locale = useLocale();

  return (
    <HomeLayout {...baseOptions(locale)}>
      <GlyphStage />
      <main className="flex-1 overflow-x-clip pt-12">
        <Sheet>
          <Panel className="grid md:grid-cols-[minmax(0,1fr)_20rem] lg:grid-cols-[minmax(0,1fr)_28rem]">
            <div className="flex flex-col justify-center px-4 py-12 md:py-16">
              <h1 className="text-4xl leading-[1.05] text-balance md:text-5xl">{t("home.title")}</h1>
              <p className="text-fd-muted-foreground mt-6 max-w-[34em] text-lg text-pretty">{t("home.lede")}</p>
              <div className="mt-8 flex flex-wrap gap-3">
                <Link to="/{-$lang}/docs/$" params={{ lang: langParam(locale), _splat: "" }} className={button.primary}>
                  {t("home.start")}
                </Link>
                <a href={GITHUB_URL} className={button.outline}>
                  {t("nav.github")}
                </a>
              </div>
            </div>
            <PortraitField className="border-fd-border aspect-square border-t md:border-t-0 md:border-l" />
          </Panel>
          <Panel>
            <div className="px-4 py-3">
              <h2 className="text-2xl">{t("home.packages")}</h2>
              <p className="text-fd-muted-foreground text-sm">{t("home.packages-lede")}</p>
            </div>
            <ul className="border-fd-border grid border-t md:grid-cols-2">
              {PACKAGES.map((name) => (
                <li key={name} className="border-fd-border border-b md:odd:border-r">
                  <Link
                    to="/{-$lang}/docs/$"
                    params={{ lang: langParam(locale), _splat: name }}
                    className="hover:bg-fd-accent focus-visible:bg-fd-accent focus-visible:outline-fd-ring block px-4 py-4 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2"
                  >
                    <span className="block font-mono text-sm font-semibold">@chia1104/motoko-{name}</span>
                    <span className="text-fd-muted-foreground mt-1 block text-sm">{t(`home.package.${name}`)}</span>
                  </Link>
                </li>
              ))}
              {/* The last cell, across the row the packages fill, says where to start. */}
              <li className="border-fd-border border-b md:col-span-2">
                <Link
                  to="/{-$lang}/docs/$"
                  params={{ lang: langParam(locale), _splat: "" }}
                  hash="install"
                  className="hover:bg-fd-accent focus-visible:bg-fd-accent focus-visible:outline-fd-ring block px-4 py-4 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2"
                >
                  <code className="block font-mono text-sm font-semibold">
                    pnpm add @chia1104/motoko-core @chia1104/motoko-pi
                  </code>
                  <span className="text-fd-muted-foreground mt-1 block text-sm">{t("home.install")}</span>
                </Link>
              </li>
            </ul>
          </Panel>
        </Sheet>
      </main>
      <SiteFooter />
    </HomeLayout>
  );
}
