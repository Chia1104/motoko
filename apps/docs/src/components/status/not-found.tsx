import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

import { useLocale } from "../../lib/i18n.ts";
import { langParam } from "../../lib/locale.ts";
import { button } from "../button.ts";

import { StatusSheet } from "./status-sheet.tsx";

/** The page the router shows for any address no route draws. */
export function NotFound() {
  const { t } = useTranslation();
  const locale = useLocale();

  return (
    <StatusSheet title={t("status.not-found.title")} lede={t("status.not-found.lede")}>
      <Link to="/{-$lang}/docs/$" params={{ lang: langParam(locale), _splat: "" }} className={button.primary}>
        {t("nav.docs")}
      </Link>
      <Link to="/{-$lang}" params={{ lang: langParam(locale) }} className={button.outline}>
        {t("status.home")}
      </Link>
    </StatusSheet>
  );
}
