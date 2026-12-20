import { useEffect, useState } from "react";

import { useThemeColor } from "../../lib/environment.ts";
import { portraitPicture } from "../../lib/portrait.ts";

import { AsciiField, AsciiFieldStatus } from "./ascii-field.tsx";
import { GlyphPortrait } from "./glyph-portrait.tsx";

/** The picture the field draws from; a size of the portrait's own detail, which the glyphs resolve. */
const PICTURE_SIZE = 256;

/** The portrait as the field's picture, or `null` until it is ready. */
function usePortraitPicture(): ImageData | null {
  const [picture, setPicture] = useState<ImageData | null>(null);

  useEffect(() => {
    let current = true;

    void portraitPicture(PICTURE_SIZE).then((next) => {
      if (current) setPicture(next);
    });

    return () => {
      current = false;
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
  const picture = usePortraitPicture();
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
