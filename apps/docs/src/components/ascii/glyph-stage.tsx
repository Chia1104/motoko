import { useThemeColor } from "../../lib/environment.ts";

import { AsciiField } from "./ascii-field.tsx";

/**
 * The home page's stage, as the hobby mode's: one field of drifting glyphs fixed behind the whole page, ignoring the
 * pointer but lighting the glyphs under it. The page's column stands on paper over it, so the field shows down both
 * sides and above. Its ink is the hair's hue at the stage's lighter tone, a texture rather than a picture.
 */
export function GlyphStage() {
  const tone = useThemeColor("--color-glyph-tone");
  const iris = useThemeColor("--color-iris");

  return (
    <div aria-hidden="true" className="bg-fd-background pointer-events-none fixed inset-0 -z-1">
      {tone && iris ? <AsciiField color={tone} lit={iris} className="absolute inset-0" /> : null}
    </div>
  );
}
