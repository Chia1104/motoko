import { useLocation } from "@tanstack/react-router";
import { defineI18n } from "fumadocs-core/i18n";
import { uiTranslations } from "fumadocs-ui/i18n";
import i18next from "i18next";

import enUS from "../locales/en-US.json";

import { DEFAULT_LOCALE, Locale, isLocale } from "./locale.ts";

export { Locale, langParam, localeOf, localePath } from "./locale.ts";

/** Fumadocs' routing: English keeps the site's own paths, every other locale prefixes them. */
export const i18n = defineI18n({
  languages: Object.values(Locale),
  defaultLanguage: DEFAULT_LOCALE,
  hideLocale: "default-locale",
});

/** Fumadocs' own words in each locale, with the names its language switcher shows. */
export const uiTranslationsByLocale = i18n
  .translations()
  .extend(uiTranslations())
  .add({ [Locale.EnUS]: { displayName: "English" } });

const resources = {
  [Locale.EnUS]: { docs: enUS },
} satisfies Record<Locale, { docs: typeof enUS }>;

function translatorFor(locale: Locale) {
  const translator = i18next.createInstance();

  // Catalogs are bundled, so the instance is ready before anything renders.
  void translator.init({
    lng: locale,
    resources,
    ns: ["docs"],
    defaultNS: "docs",
    fallbackLng: DEFAULT_LOCALE,
    initAsync: false,
    interpolation: { escapeValue: false },
  });

  return translator;
}

/** One i18next per locale, so pages prerendered side by side never share a language. */
export const translators = Object.fromEntries(
  Object.values(Locale).map((locale) => [locale, translatorFor(locale)]),
) as Record<Locale, ReturnType<typeof translatorFor>>;

/**
 * The locale of the page on screen, read from the path's first segment rather than a route's params, so an address
 * no route matches still speaks the language it asked for.
 */
export function useLocale(): Locale {
  const segment = useLocation({ select: (location) => location.pathname.split("/")[1] });

  return isLocale(segment) ? segment : DEFAULT_LOCALE;
}

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "docs";
    resources: { docs: typeof enUS };
  }
}
