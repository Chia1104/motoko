import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vite-plus/test";

import { FAVICON_COLORS, faviconSvg } from "../src/lib/favicon.ts";
import { GLYPH_RAMP } from "../src/lib/glyphs.ts";
import { SPHERE_CELL, SPHERE_CELLS, sphereGlyphs } from "../src/lib/sphere.ts";

const glyphs = sphereGlyphs();
const at = (column: number, row: number) =>
  glyphs.find((glyph) => glyph.x === (column + 0.5) * SPHERE_CELL && glyph.y === (row + 0.5) * SPHERE_CELL);

describe("the ASCII sphere", () => {
  it("leaves its corners and its highlight blank", () => {
    expect(at(0, 0)).toBeUndefined();
    expect(at(SPHERE_CELLS - 1, SPHERE_CELLS - 1)).toBeUndefined();
    expect(at(2, 2)).toBeUndefined();
  });

  it("is densest, and in shadow, on the side turned from the light", () => {
    const far = at(SPHERE_CELLS - 2, SPHERE_CELLS - 2);

    expect(far).toMatchObject({ glyph: "8", shadow: true });
  });

  it("inks only the dense half of the ramp as shadow", () => {
    for (const { glyph, shadow } of glyphs) expect(shadow).toBe(GLYPH_RAMP.indexOf(glyph) < 5);
  });
});

describe("the favicon", () => {
  it("draws every glyph of the sphere, its shadow marked", () => {
    const svg = faviconSvg();

    expect(svg.match(/<text /g)).toHaveLength(glyphs.length);
    expect(svg.match(/class="s"/g)).toHaveLength(glyphs.filter((glyph) => glyph.shadow).length);
  });

  it("carries the stylesheet's glyph and iris colours, light and dark", async () => {
    const css = await readFile(new URL("../src/styles/app.css", import.meta.url), "utf8");
    const [light, dark] = css.split(/^\.dark \{$/m);
    const token = (block: string | undefined, name: string) =>
      new RegExp(`--color-${name}: (#[0-9a-f]{6});`).exec(block ?? "")?.[1];

    expect({ glyph: token(light, "glyph"), iris: token(light, "iris") }).toEqual(FAVICON_COLORS.light);
    expect({ glyph: token(dark, "glyph"), iris: token(dark, "iris") }).toEqual(FAVICON_COLORS.dark);
  });
});
