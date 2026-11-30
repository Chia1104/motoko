import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

import { useLocale } from "../lib/i18n.ts";
import { GITHUB_URL } from "../lib/links.ts";
import { langParam } from "../lib/locale.ts";

import { GlyphTide } from "./ascii/glyph-tide.tsx";

const NAV_LINK = "text-fd-muted-foreground hover:text-fd-foreground";

/** The page's foot: the licence and the ways on, over a tide of glyphs that runs the width of the viewport. */
export function SiteFooter() {
  const { t } = useTranslation();
  const locale = useLocale();

  return (
    <footer className="bg-fd-background border-fd-border border-t">
      <div className="mx-2 flex flex-wrap items-center justify-between gap-4 px-4 pt-10 pb-6 text-sm md:mx-auto md:max-w-[48rem] lg:max-w-5xl">
        <p className="text-fd-muted-foreground">{t("footer.copyright")}</p>
        <nav aria-label={t("nav.footer")} className="flex gap-6">
          <Link to="/{-$lang}/docs/$" params={{ lang: langParam(locale), _splat: "" }} className={NAV_LINK}>
            {t("nav.docs")}
          </Link>
          <a href={GITHUB_URL} className={NAV_LINK}>
            {t("nav.github")}
          </a>
        </nav>
      </div>
      <GlyphTide className="h-24" />
    </footer>
  );
}
