import { BLANK_GLYPH, GLYPH_RAMP, glyphOfDensity, isShadowGlyph } from "./glyphs.ts";

/** Glyph cells along the icon's side. */
export const SPHERE_CELLS = 9;

/** A cell's side in the icon's own units, so the glyphs' positions are whole numbers. */
export const SPHERE_CELL = 10;

/** Where the light comes from: above, to the left and in front, as a unit vector (x right, y down, z to the reader). */
const LIGHT = (() => {
  const [x, y, z] = [-0.5, -0.6, 0.62];
  const length = Math.hypot(x, y, z);

  return { x: x / length, y: y / length, z: z / length };
})();

export interface SphereGlyph {
  /** The glyph, one character of `GLYPH_RAMP`. */
  glyph: string;
  /** Its cell's centre, in the icon's units. */
  x: number;
  y: number;
  /** Whether it is in the sphere's shadow. */
  shadow: boolean;
}

/**
 * The site's icon: a sphere lit from the upper left, drawn in glyphs. Each cell takes as much ink as the surface under
 * its centre is turned from the light, so the lit side thins to blanks and the far side fills with the ramp's densest
 * glyphs, which are its shadow. Cells outside the sphere, and those too lit to ink, have no glyph.
 */
export function sphereGlyphs(): SphereGlyph[] {
  const glyphs: SphereGlyph[] = [];

  for (let row = 0; row < SPHERE_CELLS; row++) {
    for (let column = 0; column < SPHERE_CELLS; column++) {
      const x = ((column + 0.5) / SPHERE_CELLS) * 2 - 1;
      const y = ((row + 0.5) / SPHERE_CELLS) * 2 - 1;
      const outward = x * x + y * y;

      if (outward > 1) continue;

      const z = Math.sqrt(1 - outward);
      const lit = Math.max(0, x * LIGHT.x + y * LIGHT.y + z * LIGHT.z);
      const glyph = glyphOfDensity(1 - lit);

      if (glyph === BLANK_GLYPH) continue;

      glyphs.push({
        glyph: GLYPH_RAMP[glyph] ?? "",
        x: (column + 0.5) * SPHERE_CELL,
        y: (row + 0.5) * SPHERE_CELL,
        shadow: isShadowGlyph(glyph),
      });
    }
  }

  return glyphs;
}
