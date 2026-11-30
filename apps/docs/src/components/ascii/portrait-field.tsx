import { useEffect, useState } from "react";

import { useThemeColor } from "../../lib/environment.ts";
import { portraitImages } from "../../lib/portrait.ts";
import type { PortraitImages } from "../../lib/portrait.ts";

import { AsciiField, AsciiFieldStatus } from "./ascii-field.tsx";
import { GlyphPortrait } from "./glyph-portrait.tsx";

/** The pictures the field draws from; a size of the portrait's own detail, which the glyphs resolve. */
const PICTURE_SIZE = 256;
/** Glyph cell at a 1080p canvas: small, so the portrait keeps its detail in dense glyphs. */
const CELL_SIZE = 12;

/** The portrait's pictures as blob URLs, or `null` until they are ready. */
function usePortraitImages(): PortraitImages | null {
  const [picture, setPicture] = useState<PortraitImages | null>(null);

  useEffect(() => {
    let made: PortraitImages | null = null;
    let current = true;

    void portraitImages(PICTURE_SIZE).then((next) => {
      made = next;

      if (current) setPicture(next);
    });

    return () => {
      current = false;

      if (made) {
        URL.revokeObjectURL(made.density);
        URL.revokeObjectURL(made.red);
      }
    };
  }, []);

  return picture;
}

/**
 * The home page's portrait: a field of glyphs that drifts, resolves into the portrait in solid glyphs, its eyes in the
 * iris, and lights up under the pointer. The still portrait in glyphs holds its place until the field is ready, and stays where
 * WebGPU is missing.
 */
export function PortraitField({ className }: { className?: string }) {
  const picture = usePortraitImages();
  const glyph = useThemeColor("--color-glyph");
  const iris = useThemeColor("--color-iris");
  const [status, setStatus] = useState<AsciiFieldStatus>(AsciiFieldStatus.Pending);

  return (
    <div aria-hidden="true" className={`relative isolate overflow-hidden ${className ?? ""}`}>
      <GlyphPortrait
        className={`absolute inset-0 transition-opacity duration-500 ease-[steps(4,jump-end)] motion-reduce:transition-none ${
          status === AsciiFieldStatus.Ready ? "opacity-0" : "opacity-100"
        }`}
      />
      {glyph && iris ? (
        <AsciiField
          picture={picture}
          color={glyph}
          lit={iris}
          cellSize={CELL_SIZE}
          solid
          onStatusChange={setStatus}
          className={`absolute inset-0 transition-opacity duration-500 ease-[steps(4,jump-end)] motion-reduce:transition-none ${
            status === AsciiFieldStatus.Ready ? "opacity-100" : "opacity-0"
          }`}
        />
      ) : null}
    </div>
  );
}
