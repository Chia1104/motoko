import { SPHERE_CELL, SPHERE_CELLS, sphereGlyphs } from "./sphere.ts";

/**
 * The glyph and iris tokens of `src/styles/app.css`, light then dark. A favicon cannot read the page's stylesheet, so
 * it carries them itself and follows the system's scheme; `test/sphere.test.ts` holds them to the stylesheet's.
 */
export const FAVICON_COLORS = {
  light: { glyph: "#2666d9", iris: "#d4104c" },
  dark: { glyph: "#497ee0", iris: "#ff4f82" },
} as const;

/** The ASCII sphere as a standalone SVG, the site's favicon. */
export function faviconSvg(): string {
  const size = SPHERE_CELLS * SPHERE_CELL;
  const { light, dark } = FAVICON_COLORS;
  const glyphs = sphereGlyphs()
    .map(({ glyph, x, y, shadow }) => `<text x="${x}" y="${y}"${shadow ? ' class="s"' : ""}>${glyph}</text>`)
    .join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">`,
    "<style>",
    `text{font:600 ${SPHERE_CELL * 0.9}px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;fill:${light.glyph}}`,
    `.s{fill:${light.iris}}`,
    `@media (prefers-color-scheme:dark){text{fill:${dark.glyph}}.s{fill:${dark.iris}}}`,
    "</style>",
    `<g text-anchor="middle" dominant-baseline="central">${glyphs}</g>`,
    "</svg>",
  ].join("");
}
