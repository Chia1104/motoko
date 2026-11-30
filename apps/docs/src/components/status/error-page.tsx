import { Link, useRouter } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

import { useLocale } from "../../lib/i18n.ts";
import { langParam } from "../../lib/locale.ts";
import { button } from "../button.ts";

import { StatusSheet } from "./status-sheet.tsx";

/** The page the router shows when a route fails to load or draw. The error goes no further than this page. */
export function ErrorPage() {
  const { t } = useTranslation();
  const locale = useLocale();
  const router = useRouter();

  return (
    <StatusSheet title={t("status.error.title")} lede={t("status.error.lede")}>
      {/* Reloading the route also clears its error boundary. */}
      <button type="button" onClick={() => void router.invalidate()} className={button.primary}>
        {t("status.error.retry")}
      </button>
      <Link to="/{-$lang}" params={{ lang: langParam(locale) }} className={button.outline}>
        {t("status.home")}
      </Link>
    </StatusSheet>
  );
}
