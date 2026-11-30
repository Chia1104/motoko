import { HomeLayout } from "fumadocs-ui/layouts/home";
import type { ReactNode } from "react";

import { useLocale } from "../../lib/i18n.ts";
import { baseOptions } from "../../lib/layout.tsx";
import { GlyphPortrait } from "../ascii/glyph-portrait.tsx";
import { Panel, Sheet } from "../sheet.tsx";
import { SiteFooter } from "../site-footer.tsx";

export interface StatusSheetProps {
  title: string;
  lede: string;
  /** The ways out. */
  children: ReactNode;
}

/** A page that stands in for a missing or failed one: the portrait in glyphs, what happened, then the ways out. */
export function StatusSheet({ title, lede, children }: StatusSheetProps) {
  return (
    <HomeLayout {...baseOptions(useLocale())}>
      <main className="flex-1 overflow-x-clip pt-12">
        <Sheet>
          <Panel className="px-4 py-12 text-center">
            <GlyphPortrait columns={40} className="relative mx-auto w-60" />
            <h1 className="mt-8 text-4xl text-balance">{title}</h1>
            <p className="text-fd-muted-foreground mx-auto mt-4 max-w-[34em] text-lg text-pretty">{lede}</p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">{children}</div>
          </Panel>
        </Sheet>
      </main>
      <SiteFooter />
    </HomeLayout>
  );
}
