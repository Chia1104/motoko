import { describe, expect, it } from "vite-plus/test";

import { BLANK_GLYPH, GLYPH_RAMP, darknessRanks, densityOfDarkness, glyphOfDensity, isRed } from "../src/lib/glyphs.ts";

const pixels = (...tones: number[]) => Uint8ClampedArray.from(tones.flatMap((tone) => [tone, tone, tone, 255]));

describe("the glyph ramp", () => {
  it("runs dense to sparse and ends on a dot", () => {
    expect(GLYPH_RAMP).toBe("80o();:~-.");
    expect(BLANK_GLYPH).toBe(GLYPH_RAMP.length);
  });
});

describe("a picture drawn by its darks", () => {
  it("ranks each pixel's darkness among all of them, whatever their own range", () => {
    const ranks = darknessRanks(pixels(200, 210, 220, 230));

    expect([...ranks]).toEqual([0.75, 0.5, 0.25, 0]);
  });

  it("gives equal tones the same rank", () => {
    const ranks = darknessRanks(pixels(10, 10, 250, 250));

    expect(ranks[0]).toBe(ranks[1]);
    expect(ranks[2]).toBe(0);
  });

  it("keeps the heavy glyphs for the darker half", () => {
    expect(densityOfDarkness(1)).toBe(1);
    expect(densityOfDarkness(0.5)).toBeCloseTo(0.354, 3);
  });

  it("leaves a cell under 0.06 blank and inks the rest from the ramp", () => {
    expect(glyphOfDensity(0.05)).toBe(BLANK_GLYPH);
    expect(GLYPH_RAMP[glyphOfDensity(0.06)]).toBe("-");
    expect(GLYPH_RAMP[glyphOfDensity(1)]).toBe("8");
  });
});

describe("the portrait's red", () => {
  it("is the eyes' crimson, not the skin, the lips or the hair", () => {
    expect(isRed(0xe8, 0x05, 0x4a)).toBe(true);
    expect(isRed(0xc8, 0x24, 0x5a)).toBe(true);
    expect(isRed(0xf6, 0xce, 0xc0)).toBe(false);
    expect(isRed(0xf9, 0x96, 0x91)).toBe(false);
    expect(isRed(0xa9, 0x4a, 0x4e)).toBe(false);
    expect(isRed(0x84, 0x36, 0x3d)).toBe(false);
    expect(isRed(0x2d, 0x6b, 0xd4)).toBe(false);
  });
});
