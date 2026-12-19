import { Check, ChevronRight, RotateCcw, Terminal } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { button } from "./button.ts";

const NEXT = {
  lookup: { action: "steer", to: "pending" },
  pending: { action: "restart", to: "recovered" },
  recovered: { action: "approve", to: "sent" },
  sent: { action: "replay", to: "lookup" },
  declined: { action: "replay", to: "lookup" },
} as const;

/** A local walkthrough. No model, storage, or support service is connected to the docs. */
export function SessionDemo() {
  const { t } = useTranslation();
  const [step, setStep] = useState<keyof typeof NEXT>("lookup");
  const primary = useRef<HTMLButtonElement>(null);
  const { action, to } = NEXT[step];
  const Icon = action === "replay" ? RotateCcw : action === "approve" ? Check : ChevronRight;

  return (
    <div className="border-fd-foreground bg-fd-card border-2 shadow-[4px_4px_0_var(--color-fd-foreground)]">
      <div className="bg-fd-primary text-fd-primary-foreground flex items-center gap-2 px-4 py-2 font-mono text-sm">
        <Terminal size={16} aria-hidden="true" />
        assistant/fuchikoma
        <span className="ms-auto text-xs">{t("home.demo.label")}</span>
      </div>
      <div className="p-4 sm:p-5">
        <div className="min-h-28 font-mono text-sm" aria-live="polite" aria-atomic="true">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
            <dt className="text-fd-primary">{t("home.demo.user")}</dt>
            <dd>{t("home.demo.request")}</dd>
            {step === "lookup" ? (
              <>
                <dt className="text-fd-primary">{t("home.demo.agent")}</dt>
                <dd>getTicket(42)</dd>
              </>
            ) : (
              <>
                <dt className="text-fd-primary">{t("home.demo.user")}</dt>
                <dd>{t("home.demo.instruction")}</dd>
                <dt className="text-fd-primary">{t("home.demo.agent")}</dt>
                <dd>{t("home.demo.draft")}</dd>
              </>
            )}
          </dl>
          <p className="text-fd-muted-foreground mt-3 flex items-baseline gap-2">
            <span aria-hidden="true" className="bg-iris size-2 shrink-0" />
            {t(`home.demo.${step}`)}
          </p>
        </div>
        <div className="flex flex-wrap gap-3 pt-3 max-[360px]:[&_svg]:hidden">
          <button ref={primary} type="button" className={button.outline} onClick={() => setStep(to)}>
            <Icon size={16} aria-hidden="true" />
            {t(`home.demo.${action}`)}
          </button>
          {step === "recovered" && (
            <button
              type="button"
              className={button.outline}
              onClick={() => {
                setStep("declined");
                primary.current?.focus();
              }}
            >
              {t("home.demo.decline")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
