import { Link, createFileRoute, notFound } from "@tanstack/react-router";
import { HomeLayout } from "fumadocs-ui/layouts/home";
import { BookOpen, ChevronRight, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";

import { GlyphStage } from "../../components/ascii/glyph-stage.tsx";
import { PortraitField } from "../../components/ascii/portrait-field.tsx";
import { button } from "../../components/button.ts";
import { SessionDemo } from "../../components/session-demo.tsx";
import { Panel, Sheet } from "../../components/sheet.tsx";
import { SiteFooter } from "../../components/site-footer.tsx";
import { translators, useLocale } from "../../lib/i18n.ts";
import { baseOptions } from "../../lib/layout.tsx";
import { DEFAULT_LOCALE, langParam, localeOf } from "../../lib/locale.ts";

const ROW =
  "hover:bg-fd-accent focus-visible:bg-fd-accent focus-visible:outline-fd-ring outline-none focus-visible:outline-2 focus-visible:-outline-offset-2";
const GUIDE =
  "text-fd-primary focus-visible:outline-fd-ring mt-4 inline-block text-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4";

// Pixel icons for the desktop, server, cloud, and workflow links.
const HOSTS = [
  {
    name: "electron",
    page: "node/sqlite-storage",
    path: "M1 2h18v13h-8v2h4v1H5v-1h4v-2H1zM3 4v8h14V4zM5 6h2v1h1v1h1v1H8v1H7v1H5v-1h1V9h1V8H6V7H5zM10 10h4v1h-4z",
  },
  {
    name: "node",
    page: "node",
    path: "M2 2h16v7H2zm2 2v3h12V4zm1 1h2v1H5zm4 0h2v1H9zM2 11h16v7H2zm2 2v3h12v-3zm1 1h2v1H5zm4 0h2v1H9z",
  },
  {
    name: "cloudflare",
    page: "cloudflare",
    path: "M1 10h1V8h2V6h2V4h2V3h5v1h2v2h1v3h2v1h1v5h-2v2H3v-1H1zm2 1v3h2v1h11v-1h1v-3h-3V7h-1V5H8v1H7v2H6v2H4v1z",
  },
  {
    name: "durable",
    page: "durable",
    path: "M1 1h7v3h8v8h3v7h-7v-7h2V6H8v2H1zm2 2v3h3V3zm11 11v3h3v-3zM1 12h7v7H1zm2 2v3h3v-3zM4 9h1v2H4zm5 6h2v1H9z",
  },
] as const;

const GROUPS = [
  { group: "contract", packages: ["core", "wire"] },
  { group: "runtimes", packages: ["pi", "durable"] },
  { group: "hosts", packages: ["node", "cloudflare", "store-postgres", "store-mysql"] },
  { group: "browser", packages: ["client"] },
] as const;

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
  const lang = langParam(locale);

  return (
    <HomeLayout {...baseOptions(locale)}>
      <GlyphStage />
      <div className="flex-1 overflow-x-clip pt-4 md:pt-8">
        <Sheet>
          <Panel>
            <div className="grid items-center md:grid-cols-[minmax(0,1fr)_44%]">
              <div className="px-5 py-9 sm:px-8 lg:px-12 lg:py-12">
                <h1 className="flex items-baseline gap-[0.12em] text-[min(20vw,5rem)] leading-none md:text-8xl lg:text-9xl">
                  {t("home.title")}
                  <span className="bg-fd-primary h-[0.68em] w-[0.32em]" aria-hidden="true" />
                </h1>
                <p className="mt-5 max-w-[22em] text-2xl leading-tight font-medium text-balance lg:text-[1.75rem]">
                  {t("home.tagline")}
                </p>
                <p className="text-fd-muted-foreground mt-4 max-w-[28em] leading-relaxed text-pretty">
                  {t("home.lede")}
                </p>
                <div className="mt-7 flex flex-wrap gap-3 max-[360px]:[&_svg]:hidden">
                  <Link to="/{-$lang}/docs/$" params={{ lang, _splat: "quickstart" }} className={button.primary}>
                    <Terminal size={16} aria-hidden="true" />
                    {t("home.start")}
                  </Link>
                  <Link to="/{-$lang}/docs/$" params={{ lang, _splat: "" }} className={button.outline}>
                    <BookOpen size={16} aria-hidden="true" />
                    {t("home.docs")}
                  </Link>
                </div>
              </div>
              <div className="border-fd-border relative flex aspect-[2/1] items-center overflow-hidden border-t md:aspect-square md:border-t-0">
                <PortraitField className="aspect-square w-full shrink-0" />
              </div>
            </div>
            <nav aria-label={t("home.hosts")} className="border-fd-border grid grid-cols-2 border-t md:grid-cols-4">
              {HOSTS.map(({ name, page, path }) => (
                <Link
                  key={name}
                  to="/{-$lang}/docs/$"
                  params={{ lang, _splat: page }}
                  className={`${ROW} border-fd-border flex items-center gap-3 px-3 py-5 max-[370px]:flex-col max-[370px]:gap-1 max-[370px]:text-center not-last:border-r max-md:even:border-r-0 max-md:nth-[-n+2]:border-b lg:px-8`}
                >
                  <svg viewBox="0 0 20 20" className="text-fd-primary size-8 shrink-0 fill-current" aria-hidden="true">
                    <path fillRule="evenodd" d={path} />
                  </svg>
                  <span>
                    <span className="font-pixel block text-lg leading-tight">{t(`home.host.${name}.name`)}</span>
                    <span className="text-fd-muted-foreground block text-xs">{t(`home.host.${name}.detail`)}</span>
                  </span>
                </Link>
              ))}
            </nav>
          </Panel>
          <Panel className="grid items-center gap-6 px-5 py-9 sm:px-8 md:grid-cols-[2fr_3fr] lg:gap-14 lg:p-12">
            <div>
              <h2 className="text-3xl lg:text-4xl">{t("home.demo.title")}</h2>
              <p className="text-fd-muted-foreground mt-3 leading-relaxed text-pretty">{t("home.demo.lede")}</p>
              <Link to="/{-$lang}/docs/$" params={{ lang, _splat: "core/the-session-contract" }} className={GUIDE}>
                {t("home.demo.guide")}
              </Link>
            </div>
            <SessionDemo />
          </Panel>
          <Panel>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 px-5 py-6 sm:px-8 lg:px-12">
              <h2 className="text-3xl lg:text-4xl">{t("home.packages")}</h2>
              <Link to="/{-$lang}/docs/$" params={{ lang, _splat: "choosing-packages" }} className={GUIDE}>
                {t("home.choose")}
              </Link>
            </div>
            {GROUPS.map(({ group, packages }) => (
              <div
                key={group}
                className="border-fd-border grid border-t md:grid-cols-[11rem_1fr] lg:grid-cols-[15rem_1fr]"
              >
                <h3 className="bg-fd-muted px-5 py-3 text-lg sm:px-8 lg:ps-12">{t(`home.group.${group}`)}</h3>
                <ul className="divide-fd-border divide-y">
                  {packages.map((name) => (
                    <li key={name}>
                      <Link
                        to="/{-$lang}/docs/$"
                        params={{ lang, _splat: name }}
                        className={`${ROW} grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-5 py-4 sm:px-8 lg:grid-cols-[18rem_1fr_auto]`}
                      >
                        <span className="font-mono text-sm font-medium [overflow-wrap:anywhere]">
                          @chia1104/motoko-{name}
                        </span>
                        <span className="text-fd-muted-foreground text-sm max-lg:col-start-1">
                          {t(`home.package.${name}`)}
                        </span>
                        <ChevronRight
                          size={16}
                          className="text-fd-primary max-lg:col-start-2 max-lg:row-span-2 max-lg:row-start-1"
                          aria-hidden="true"
                        />
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </Panel>
        </Sheet>
      </div>
      <SiteFooter />
    </HomeLayout>
  );
}
