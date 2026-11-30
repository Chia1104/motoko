import { BLANK_GLYPH, GLYPH_RAMP, glyphOfDensity, unit } from "./glyphs.ts";

/** Rows of glyphs the tide stands in. */
export const TIDE_ROWS = 8;

/** A glyph cell's side, in CSS pixels. */
export const TIDE_CELL = 12;

/** Frames a second: the tide steps from one frame to the next, as a pixel screen would, rather than gliding. */
export const TIDE_FPS = 8;

/** The water's surface at a column and a tick, in rows from the top: three swells of different lengths and speeds. */
function surfaceAt(column: number, tick: number): number {
  const seconds = tick / TIDE_FPS;

  return (
    TIDE_ROWS * 0.4 +
    1.1 * Math.sin(column * 0.23 + seconds * 0.9) +
    0.8 * Math.sin(column * 0.09 - seconds * 0.55) +
    0.4 * Math.sin(column * 0.57 + seconds * 1.7)
  );
}

/**
 * The glyph in a cell of the tide at a tick, or `BLANK_GLYPH` in the air above it. Below the surface the ink deepens
 * with depth to the ramp's densest glyphs, its dense half the shadow; just above it, now and then, spray takes the
 * lightest glyph. Every scatter is a stable hash of the cell and the tick, so a frame drawn twice is the same.
 */
export function tideGlyph(column: number, row: number, tick: number): number {
  const surface = surfaceAt(column, tick);
  const depth = row + 0.5 - surface;

  if (depth < 0) return depth > -1 && unit(column, tick) < 0.12 ? GLYPH_RAMP.length - 1 : BLANK_GLYPH;

  // The texture under the surface shimmers four times slower than the frames.
  const shimmer = (unit(column * TIDE_ROWS + row, tick >> 2) - 0.5) * 0.14;
  const density = 0.08 + depth / Math.max(1, TIDE_ROWS - surface) + shimmer;

  return glyphOfDensity(Math.min(1, Math.max(0, density)));
}
