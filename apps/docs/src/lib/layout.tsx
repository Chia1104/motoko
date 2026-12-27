import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

import { SphereIcon } from "../components/sphere-icon.tsx";

import { catalogs } from "./i18n.ts";
import { GITHUB_URL } from "./links.ts";
import { localePath } from "./locale.ts";
import type { Locale } from "./locale.ts";

/** The header the home page and the docs share; Fumadocs adds the search, the theme switch and the language switcher. */
export function baseOptions(locale: Locale): BaseLayoutProps {
  const t = catalogs[locale];

  return {
    nav: {
      url: localePath(locale, "/"),
      title: (
        <>
          <SphereIcon className="size-8" />
          <span className="font-pixel text-lg">Motoko</span>
        </>
      ),
    },
    githubUrl: GITHUB_URL,
    links: [{ text: t.nav.docs, url: localePath(locale, "/docs"), active: "nested-url" }],
  };
}
