import { Suspense, lazy, useState } from "react";

import { useIdle, useReducedMotion } from "../../lib/environment.ts";
import type { PortraitImages } from "../../lib/portrait.ts";

/** A static import would put the whole shader runtime in the first scripts of the page. */
const AsciiFieldLayer = lazy(() => import("./ascii-field-layer.tsx"));

export const AsciiFieldStatus = {
  Pending: "pending",
  Ready: "ready",
  Unavailable: "unavailable",
} as const;

export type AsciiFieldStatus = (typeof AsciiFieldStatus)[keyof typeof AsciiFieldStatus];

export interface AsciiFieldProps {
  /** The pictures the glyphs resolve into, bright where they should be dense; `null` leaves the drifting noise. */
  picture?: PortraitImages | null;
  /** `#rrggbb` the glyphs are inked in; the field is transparent between them. */
  color: string;
  /** `#rrggbb` the glyphs under the pointer, and the picture's own red, are lit in. */
  lit: string;
  /** Glyph cell in pixels at a 1080p canvas. */
  cellSize?: number;
  /** Inks every glyph in full and leaves the darkest cells blank, for a picture; otherwise each is as bright as its cell. */
  solid?: boolean;
  /** Most canvas pixels drawn per CSS pixel. */
  maxDensity?: number;
  /** Told once the shader either paints or cannot run here, so the consumer can show a fallback. */
  onStatusChange?: (status: AsciiFieldStatus) => void;
  className?: string;
}

/**
 * A field of glyphs, as the hobby mode's stage: noise that drifts, `picture` drawn through the same characters with its
 * own red in the lit colour, and the pointer's trail lit among them. It redraws only while the reader is active, renders
 * nothing until the page is idle, and nothing at all where WebGPU is missing. Under reduced motion it holds still: no
 * drift, no trail, no fades.
 */
export function AsciiField({
  picture = null,
  color,
  lit,
  cellSize = 10,
  solid = false,
  maxDensity = 1.5,
  onStatusChange,
  className,
}: AsciiFieldProps) {
  const idle = useIdle();
  const reduceMotion = useReducedMotion();
  const [status, setStatus] = useState<AsciiFieldStatus>(AsciiFieldStatus.Pending);
  const report = (next: AsciiFieldStatus) => {
    setStatus(next);
    onStatusChange?.(next);
  };

  return (
    <div aria-hidden="true" className={`pointer-events-none overflow-hidden ${className ?? ""}`}>
      {idle && status !== AsciiFieldStatus.Unavailable ? (
        <Suspense fallback={null}>
          <AsciiFieldLayer
            picture={picture}
            color={color}
            lit={lit}
            cellSize={cellSize}
            solid={solid}
            maxDensity={maxDensity}
            animating={!reduceMotion}
            onReady={() => report(AsciiFieldStatus.Ready)}
            onUnavailable={() => report(AsciiFieldStatus.Unavailable)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
