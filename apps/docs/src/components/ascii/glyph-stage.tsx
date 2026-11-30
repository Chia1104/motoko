import { useMediaQuery, useThemeColor } from "../../lib/environment.ts";

import { AsciiField } from "./ascii-field.tsx";

/**
 * Where the stage shows: the sheet's column is 64rem at its widest, so from 72rem the field has 4rem down each side.
 * Narrower, the column covers all but a sliver of it, and a full-screen shader would run for that sliver alone.
 */
const SIDES_SHOW = "(min-width: 72rem)";

/**
 * The home page's stage, as the hobby mode's: one field of drifting glyphs fixed behind the whole page, ignoring the
 * pointer but lighting the glyphs under it. The page's column stands on paper over it, so the field shows down both
 * sides and above, and only where those sides are wide enough to see. Its ink is the hair's hue at the stage's lighter
 * tone, a texture rather than a picture.
 */
export function GlyphStage() {
  const sides = useMediaQuery(SIDES_SHOW, false);
  const tone = useThemeColor("--color-glyph-tone");
  const iris = useThemeColor("--color-iris");

  return (
    <div aria-hidden="true" className="bg-fd-background pointer-events-none fixed inset-0 -z-1">
      {sides && tone && iris ? <AsciiField color={tone} lit={iris} className="absolute inset-0" /> : null}
    </div>
  );
}
