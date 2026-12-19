import { darknessRanks, densityOfDarkness, glyphOfDensity, isRed } from "./glyphs.ts";

/** The portrait the ASCII surfaces draw, a square. */
export const PORTRAIT_URL = "/portrait.jpg";

/** One cell of the portrait in glyphs: which glyph, and whether it is the portrait's red. */
export interface PortraitCell {
  glyph: number;
  red: boolean;
}

async function pixelsOf(url: string, size: number): Promise<ImageData | null> {
  const response = await fetch(url);

  if (!response.ok) return null;

  const bitmap = await createImageBitmap(await response.blob(), {
    resizeWidth: size,
    resizeHeight: size,
    resizeQuality: "high",
  });
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;

  const context = canvas.getContext("2d", { willReadFrequently: true });

  if (!context) return null;

  context.drawImage(bitmap, 0, 0);
  bitmap.close();

  return context.getImageData(0, 0, size, size);
}

/** The portrait as `columns` by `columns` glyph cells, drawn by its darks; `null` when it cannot be read. */
export async function portraitCells(columns: number): Promise<PortraitCell[] | null> {
  // A picture that cannot be fetched leaves the surface on what it shows without it.
  return cellsOf(columns).catch(() => null);
}

async function cellsOf(columns: number): Promise<PortraitCell[] | null> {
  const pixels = await pixelsOf(PORTRAIT_URL, columns);

  if (!pixels) return null;

  const ranks = darknessRanks(pixels.data);

  return Array.from(ranks, (darkness, index) => ({
    glyph: glyphOfDensity(densityOfDarkness(darkness)),
    red: isRed(pixels.data[index * 4] ?? 0, pixels.data[index * 4 + 1] ?? 0, pixels.data[index * 4 + 2] ?? 0),
  }));
}

/** The red's brightness, from which the field picks the ramp's densest glyph. */
const RED_TONE = 235;
/** How far, in the picture's pixels, the red reaches past the red pixels, so an eye covers whole glyph cells. */
const RED_REACH = 3;

/** Which pixels are the portrait's red, or within `RED_REACH` of one. */
function redAround(pixels: ImageData): Uint8Array {
  const { width, height, data } = pixels;
  const red = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;

      if (!isRed(data[index * 4] ?? 0, data[index * 4 + 1] ?? 0, data[index * 4 + 2] ?? 0)) continue;

      for (let dy = -RED_REACH; dy <= RED_REACH; dy++) {
        for (let dx = -RED_REACH; dx <= RED_REACH; dx++) {
          const nx = x + dx;
          const ny = y + dy;

          if (nx >= 0 && nx < width && ny >= 0 && ny < height) red[ny * width + nx] = 1;
        }
      }
    }
  }

  return red;
}

/**
 * The portrait as the glyph field's picture, `size` pixels square: its density in the red channel, and its own red in
 * the green. The field picks its densest glyphs for the brightest cells, so the density draws the portrait by its darks
 * there too, where the photo itself, on its light paper, would fill the whole frame with heavy glyphs. The green marks
 * the portrait's red, its eyes, which the field inks in the iris. `null` when the portrait cannot be read.
 */
export async function portraitPicture(size: number): Promise<ImageData | null> {
  // A picture that cannot be fetched leaves the field on its noise.
  return pictureOf(size).catch(() => null);
}

async function pictureOf(size: number): Promise<ImageData | null> {
  const pixels = await pixelsOf(PORTRAIT_URL, size);

  if (!pixels) return null;

  const ranks = darknessRanks(pixels.data);
  const reds = redAround(pixels);
  const picture = new ImageData(size, size);

  for (const [index, darkness] of ranks.entries()) {
    picture.data.set([Math.round(densityOfDarkness(darkness) * 255), reds[index] ? RED_TONE : 0, 0, 255], index * 4);
  }

  return picture;
}
