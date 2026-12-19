/**
 * The languages the site is written in, by the codes its URLs use. English is the site's own address; every other
 * locale is the first segment of its path. A locale added here needs its catalog in `src/locales` and its entry in
 * `i18n.ts`, and a translated docs page is `name.<locale>.mdx` beside the English one.
 */
export const Locale = {
  EnUS: "en-US",
  ZhTW: "zh-TW",
} as const;

export type Locale = (typeof Locale)[keyof typeof Locale];

export const DEFAULT_LOCALE: Locale = Locale.EnUS;

export function isLocale(value: string | undefined): value is Locale {
  return Object.values<string | undefined>(Locale).includes(value);
}

/** The locale a URL's optional first segment names: none is English, and an unknown one is no locale. */
export function localeOf(lang: string | undefined): Locale | undefined {
  if (lang === undefined) return DEFAULT_LOCALE;

  return isLocale(lang) ? lang : undefined;
}

/** The `{-$lang}` segment for a locale, which English leaves out. */
export function langParam(locale: Locale): Locale | undefined {
  return locale === DEFAULT_LOCALE ? undefined : locale;
}

/** A site path in a locale: `/docs` stays `/docs` in English and takes the locale's prefix in any other. */
export function localePath(locale: Locale, path: string): string {
  if (locale === DEFAULT_LOCALE) return path;

  return path === "/" ? `/${locale}` : `/${locale}${path}`;
}
