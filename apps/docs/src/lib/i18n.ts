import { useLocation } from "@tanstack/react-router";
import { defineI18n } from "fumadocs-core/i18n";
import { uiTranslations } from "fumadocs-ui/i18n";
import type { Translations } from "fumadocs-ui/i18n";
import i18next from "i18next";

import enUS from "../locales/en-US.json";
import zhTW from "../locales/zh-TW.json";

import { DEFAULT_LOCALE, Locale, isLocale } from "./locale.ts";

export { Locale, langParam, localeOf, localePath } from "./locale.ts";

/** Fumadocs' routing: English keeps the site's own paths, every other locale prefixes them. */
export const i18n = defineI18n({
  languages: Object.values(Locale),
  defaultLanguage: DEFAULT_LOCALE,
  hideLocale: "default-locale",
});

/** Fumadocs' own words in Traditional Chinese, which fumadocs-ui ships no preset for. */
const fumadocsZhTW = {
  "Ask AI(AI chat button)": "詢問 AI",
  "Back to Home(404 not found page)": "回到首頁",
  "Choose a language(language switcher)": "選擇語言",
  "Close Banner(banner)(aria-label)": "關閉橫幅",
  "Close Search(search dialog)(aria-label)": "關閉搜尋",
  "Close Sidebar(aria-label)": "關閉側欄",
  "Close Sidebar(sidebar)(aria-label)": "關閉側欄",
  "Close(image zoom)(aria-label)": "關閉",
  "Collapse Sidebar(sidebar)(aria-label)": "收合側欄",
  "Copied Anchor Link(heading anchor)(aria-label)": "已複製錨點連結",
  "Copied Link(accordion)(aria-label)": "已複製連結",
  "Copied Markdown(page actions)": "已複製 Markdown",
  "Copied Text(code block)(aria-label)": "已複製文字",
  "Copy Anchor Link(heading anchor)(aria-label)": "複製錨點連結",
  "Copy Link(accordion)(aria-label)": "複製連結",
  "Copy Markdown(page actions)": "複製 Markdown",
  "Copy Text(code block)(aria-label)": "複製文字",
  "Dark(theme switcher)(aria-label)": "深色",
  "Default(type table)": "預設值",
  "Edit on GitHub(edit page)": "在 GitHub 上編輯",
  "Hide Sidebar(sidebar)": "隱藏側欄",
  "Image Thumbnails(image zoom)(aria-label)": "圖片縮圖",
  "Image Viewer(image zoom)(aria-label)": "圖片檢視器",
  "Images(image zoom)(aria-label)": "圖片",
  "Language(language switcher)": "語言",
  "Last updated on(page footer)": "最後更新於",
  "Layout Tab(layout tab trigger)": "版面分頁",
  "Light(theme switcher)(aria-label)": "淺色",
  "Next Page(pagination)": "下一頁",
  "No Headings(table of contents)": "沒有標題",
  "No results found(search dialog)": "找不到結果",
  "On this page(table of contents)": "本頁內容",
  "Open Search(search trigger)(aria-label)": "開啟搜尋",
  "Open Sidebar(aria-label)": "開啟側欄",
  "Open Sidebar(sidebar)(aria-label)": "開啟側欄",
  "Open in ChatGPT(page actions)": "在 ChatGPT 中開啟",
  "Open in Claude(page actions)": "在 Claude 中開啟",
  "Open in Cursor(page actions)": "在 Cursor 中開啟",
  "Open in GitHub(page actions)": "在 GitHub 中開啟",
  "Open in Scira AI(page actions)": "在 Scira AI 中開啟",
  "Open(page actions)": "開啟",
  "Options(aria-label)": "選項",
  "Page Not Found(404 not found page)": "找不到頁面",
  "Parameters(type table)": "參數",
  "Previous Page(pagination)": "上一頁",
  "Prop(type table)": "屬性",
  "Read {url}, I want to ask questions about it.(page actions)": "請閱讀 {url}，我想問一些關於它的問題。",
  "Returns(type table)": "回傳值",
  "Search failed(search dialog)": "搜尋失敗",
  "Search failed, showing results for {query}(search dialog)": "搜尋失敗，顯示 {query} 的結果",
  "Search(search dialog)": "搜尋",
  "Search(search trigger)": "搜尋",
  "Show Sidebar(sidebar)": "顯示側欄",
  "Skip to Content(skip link)": "跳到內容",
  "System(theme switcher)(aria-label)": "跟隨系統",
  "Table of Contents(inline table of contents)": "目錄",
  "The page you are looking for might have been removed, had its name changed, or is temporarily unavailable.(404 not found page)":
    "你要找的頁面可能已被移除、改名，或暫時無法使用。",
  "Theme(site menu)": "主題",
  "Toggle Menu(home layout header)(aria-label)": "切換選單",
  "Toggle Theme(theme switcher)(aria-label)": "切換主題",
  "Type(type table)": "型別",
  "View as Markdown(page actions)": "以 Markdown 檢視",
  "Zoom In(image zoom)(aria-label)": "放大",
  "Zoom Out(image zoom)(aria-label)": "縮小",
  "carousel(image zoom)(aria-roledescription)": "輪播",
  "slide(image zoom)(aria-roledescription)": "投影片",
  "{index} of {total}(image zoom)": "第 {index} 張，共 {total} 張",
} satisfies Omit<Translations, "displayName">;

/** Fumadocs' own words in each locale, with the names its language switcher shows. */
export const uiTranslationsByLocale = i18n
  .translations()
  .extend(uiTranslations())
  .add({
    [Locale.EnUS]: { displayName: "English" },
    [Locale.ZhTW]: { displayName: "繁體中文", ...fumadocsZhTW },
  });

const resources = {
  [Locale.EnUS]: { docs: enUS },
  [Locale.ZhTW]: { docs: zhTW },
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
