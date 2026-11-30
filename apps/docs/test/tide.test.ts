import { describe, expect, it } from "vite-plus/test";

import { BLANK_GLYPH, GLYPH_RAMP, isShadowGlyph } from "../src/lib/glyphs.ts";
import { TIDE_ROWS, tideColumn } from "../src/lib/tide.ts";

const tideGlyph = (column: number, row: number, tick: number) => tideColumn(column, tick)[row] ?? BLANK_GLYPH;

const COLUMNS = 120;
const TICKS = [0, 1, 7, 40, 333];

describe("the tide of glyphs", () => {
  it("leaves the top row to the air, with now and then a fleck of spray", () => {
    for (const tick of TICKS) {
      for (let column = 0; column < COLUMNS; column++) {
        expect([BLANK_GLYPH, GLYPH_RAMP.length - 1]).toContain(tideGlyph(column, 0, tick));
      }
    }
  });

  it("is in shadow all along its bottom row", () => {
    for (const tick of TICKS) {
      for (let column = 0; column < COLUMNS; column++) {
        expect(isShadowGlyph(tideGlyph(column, TIDE_ROWS - 1, tick))).toBe(true);
      }
    }
  });

  it("deepens downwards: no column is lighter below than a row above it, beyond its shimmer", () => {
    for (let column = 0; column < COLUMNS; column++) {
      const glyphs = Array.from({ length: TIDE_ROWS }, (_, row) => tideGlyph(column, row, 3));
      const inked = glyphs.filter((glyph) => glyph !== BLANK_GLYPH);

      for (let row = 1; row < inked.length; row++) {
        expect(inked[row]).toBeLessThanOrEqual((inked[row - 1] ?? BLANK_GLYPH) + 1);
      }
    }
  });

  it("draws the same frame twice for the same tick", () => {
    expect(tideGlyph(17, 4, 99)).toBe(tideGlyph(17, 4, 99));
  });
});
