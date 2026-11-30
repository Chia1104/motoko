import { BLANK_GLYPH, GLYPH_CELL, GLYPH_RAMP, glyphOfDensity, unit } from "./glyphs.ts";

/** A glyph cell's side, in CSS pixels: the grid every ASCII surface shares. */
export const TIDE_CELL = GLYPH_CELL;

/** The tide's height, in CSS pixels. */
const TIDE_HEIGHT = 100;

/** Rows of glyphs the tide stands in. */
export const TIDE_ROWS = Math.round(TIDE_HEIGHT / TIDE_CELL);

/** Frames a second: the tide steps from one frame to the next, as a pixel screen would, rather than gliding. */
export const TIDE_FPS = 8;

/**
 * The water's surface at a column and a tick, in CSS pixels from the top: three swells of different lengths and speeds,
 * measured in pixels so the cell can change without changing the sea.
 */
function surfaceAt(column: number, tick: number): number {
  const x = column * TIDE_CELL;
  const seconds = tick / TIDE_FPS;

  return (
    TIDE_HEIGHT * 0.4 +
    13 * Math.sin(x * 0.019 + seconds * 0.9) +
    10 * Math.sin(x * 0.0075 - seconds * 0.55) +
    5 * Math.sin(x * 0.0475 + seconds * 1.7)
  );
}

/**
 * The glyphs down one column of the tide at a tick, top to bottom, `BLANK_GLYPH` in the air above it. Below the surface
 * the ink deepens with depth to the ramp's densest glyphs, its dense half the shadow; just above it, now and then,
 * spray takes the lightest glyph. Every scatter is a stable hash of the cell and the tick, so a frame drawn twice is
 * the same.
 */
export function tideColumn(column: number, tick: number): number[] {
  const surface = surfaceAt(column, tick);
  const depthOfWater = Math.max(TIDE_CELL, TIDE_HEIGHT - surface);

  return Array.from({ length: TIDE_ROWS }, (_, row) => {
    const depth = (row + 0.5) * TIDE_CELL - surface;

    if (depth < 0) return depth > -TIDE_CELL && unit(column, tick) < 0.12 ? GLYPH_RAMP.length - 1 : BLANK_GLYPH;

    // The texture under the surface shimmers four times slower than the frames.
    const shimmer = (unit(column * TIDE_ROWS + row, tick >> 2) - 0.5) * 0.14;
    const density = 0.08 + depth / depthOfWater + shimmer;

    return glyphOfDensity(Math.min(1, Math.max(0, density)));
  });
}
