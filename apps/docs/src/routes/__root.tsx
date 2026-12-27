import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { i18nProvider } from "fumadocs-ui/i18n";
import { RootProvider } from "fumadocs-ui/provider/tanstack";
import { lazy } from "react";

import { uiTranslationsByLocale, useLocale } from "../lib/i18n.ts";
import { SITE_URL } from "../lib/links.ts";
import appCss from "../styles/app.css?url";

/** A static import would put the search engine in the first scripts of every page. */
const StaticSearchDialog = lazy(() =>
  import("../components/search.tsx").then((search) => ({ default: search.StaticSearchDialog })),
);

const SOCIAL_IMAGE = `${SITE_URL}/og.png`;
const SOCIAL_IMAGE_ALT = "Motoko. A portable, durable runtime for interactive AI agents.";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      // Each page's own title replaces it; the not-found and error pages have none.
      { title: "Motoko" },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "Motoko" },
      { property: "og:image", content: SOCIAL_IMAGE },
      { property: "og:image:type", content: "image/png" },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: SOCIAL_IMAGE_ALT },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:image", content: SOCIAL_IMAGE },
      { name: "twitter:image:alt", content: SOCIAL_IMAGE_ALT },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/svg+xml", href: "/icon.svg" },
    ],
  }),
  component: RootComponent,
});

function RootComponent() {
  const locale = useLocale();

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body className="flex min-h-screen flex-col">
        <RootProvider search={{ SearchDialog: StaticSearchDialog }} i18n={i18nProvider(uiTranslationsByLocale, locale)}>
          <Outlet />
        </RootProvider>
        <Scripts />
      </body>
    </html>
  );
}
