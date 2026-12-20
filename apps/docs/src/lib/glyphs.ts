/**
 * The glyphs every ASCII surface draws with, and how a picture becomes glyphs, ported from the Chia1104 design system's
 * hobby mode (`@chia/shaders`' `utils/ascii-glyphs.ts`). The ramp runs dense to sparse and ends on a dot, so even the
 * darkest stretch keeps the grid visible.
 */
export const GLYPH_RAMP = "80o();:~-.";

/**
 * Every ASCII surface's glyph cell, in CSS pixels, so the portrait, the stage behind the page and the tide at its foot
 * stand on one grid, set in the one pixel face (`GLYPH_FONT`).
 */
export const GLYPH_CELL = 5;

/** The site's pixel face, which every ASCII surface draws its glyphs in. */
export const GLYPH_FONT = "Geist Pixel Variable";

/** A cell of paper with no glyph in it. */
export const BLANK_GLYPH = GLYPH_RAMP.length;

/** Tiles in one colour's row of a glyph atlas: the ramp, then the blank. */
export const GLYPH_TILES = GLYPH_RAMP.length + 1;

/** The dense half of the ramp, which every ASCII surface inks in the iris as its shadow. */
const SHADOW_GLYPHS = 5;

/** Whether a glyph is in the dense half of the ramp: a shadow, inked in the iris rather than the hair's blue. */
export function isShadowGlyph(glyph: number): boolean {
  return glyph < SHADOW_GLYPHS;
}

/** Above 1, only a picture's darker half takes the heavy glyphs. */
const PICTURE_GAMMA = 1.5;

/** Below this a cell is left blank rather than given the lightest glyph. */
const BLANK_BELOW = 0.06;

/** A stable pseudo-random number in `[0, 1)` for a pair of integers, for every scatter and flicker. */
export function unit(a: number, b: number): number {
  let value = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35);
  value ^= value >>> 15;
  value = Math.imul(value, 0x2c1b3c6d);
  value ^= value >>> 12;

  return ((value >>> 0) % 4096) / 4096;
}

/**
 * Each pixel's darkness as its rank among all of them, 0 for the lightest and near 1 for the darkest. Ranking spreads
 * any picture over the whole ramp, however narrow its own range of tones. `rgba` holds four bytes a pixel.
 */
export function darknessRanks(rgba: Uint8ClampedArray): Float32Array {
  const count = Math.floor(rgba.length / 4);
  const tones = new Uint8Array(count);
  const below = new Float32Array(257);

  for (let index = 0; index < count; index++) {
    const tone = Math.round(
      0.2126 * (rgba[index * 4] ?? 0) + 0.7152 * (rgba[index * 4 + 1] ?? 0) + 0.0722 * (rgba[index * 4 + 2] ?? 0),
    );
    tones[index] = tone;
    below[tone + 1] = (below[tone + 1] ?? 0) + 1;
  }

  for (let tone = 1; tone < below.length; tone++) below[tone] = (below[tone] ?? 0) + (below[tone - 1] ?? 0);

  return Float32Array.from(tones, (tone) => 1 - (below[tone + 1] ?? 0) / count);
}

/**
 * The ink a cell `darkness` (0 to 1) dark should carry. A picture is drawn by its darks in either theme, the way a pen
 * would: brightness as density turns a portrait on a light ground into one solid shape.
 */
export function densityOfDarkness(darkness: number): number {
  return darkness ** PICTURE_GAMMA;
}

/** The glyph for a cell that should carry `density` (0 to 1) of ink. */
export function glyphOfDensity(density: number): number {
  return density < BLANK_BELOW ? BLANK_GLYPH : Math.round((1 - density) * (GLYPH_RAMP.length - 1));
}

/**
 * Whether a pixel is the portrait's red, its eyes, which keeps its colour among the glyphs: a vivid red with almost no
 * green, unlike the lips' and the skin's warmer, greener reds.
 */
export function isRed(red: number, green: number, blue: number): boolean {
  return red > 120 && red - blue > 40 && green < red * 0.25;
}

export interface GlyphPalette {
  ink: string;
  paper: string;
  accent: string;
  font: string;
}

/** Reads a palette off an element styled with a background, a text and an outline colour. */
export function glyphPaletteOf(style: CSSStyleDeclaration): GlyphPalette {
  return { ink: style.color, paper: style.backgroundColor, accent: style.outlineColor, font: style.fontFamily };
}

/** Inks the ramp along one row of `cellPixels` square tiles, leaving the blank tile after it empty. */
function inkRamp(context: CanvasRenderingContext2D, cellPixels: number, fontScale: number, font: string, row: number) {
  context.font = `600 ${Math.round(cellPixels * fontScale)}px ${font}`;
  context.textAlign = "center";
  context.textBaseline = "middle";

  for (const [tile, glyph] of [...GLYPH_RAMP].entries()) {
    context.fillText(glyph, (tile + 0.5) * cellPixels, (row + 0.5) * cellPixels);
  }
}

/**
 * Fills `atlas` with one opaque tile per glyph, already on the paper: a row in the ink, a row in the accent. Tile
 * `row * GLYPH_TILES + glyph` is then a single copy onto a cell.
 */
export function inkGlyphAtlas(
  atlas: HTMLCanvasElement,
  cellPixels: number,
  palette: GlyphPalette,
  fontScale = 0.9,
): void {
  const context = atlas.getContext("2d");

  if (!context) return;

  atlas.width = GLYPH_TILES * cellPixels;
  atlas.height = 2 * cellPixels;
  context.fillStyle = palette.paper;
  context.fillRect(0, 0, atlas.width, atlas.height);

  for (const [row, color] of [palette.ink, palette.accent].entries()) {
    context.fillStyle = color;
    inkRamp(context, cellPixels, fontScale, palette.font, row);
  }
}

/**
 * The ramp as masks for a shader, in the pixel face: one row of `cellPixels` square tiles, a glyph white on
 * transparent in each, so a texel's alpha is how much of its cell the glyph covers, and the blank tile last.
 */
export function glyphMasks(cellPixels: number, fontScale: number): ImageData | null {
  const canvas = document.createElement("canvas");
  canvas.width = GLYPH_TILES * cellPixels;
  canvas.height = cellPixels;

  const context = canvas.getContext("2d", { willReadFrequently: true });

  if (!context) return null;

  context.fillStyle = "#ffffff";
  inkRamp(context, cellPixels, fontScale, `"${GLYPH_FONT}"`, 0);

  return context.getImageData(0, 0, canvas.width, canvas.height);
}
