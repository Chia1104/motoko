import { useEffect, useRef, useState } from "react";

import { useThemeColor } from "../../lib/environment.ts";
import { BLANK_GLYPH, GLYPH_CELL, GLYPH_FONT, glyphPaletteOf, inkGlyphAtlas } from "../../lib/glyphs.ts";
import { portraitCells } from "../../lib/portrait.ts";
import type { PortraitCell } from "../../lib/portrait.ts";

const MAX_PIXEL_RATIO = 2;

/** Cells along the portrait's side for a box this wide, on the grid every ASCII surface shares. */
function columnsFor(width: number): number {
  return Math.max(8, Math.round(width / GLYPH_CELL));
}

/**
 * The portrait in glyphs, still: drawn by its darks on a 2D canvas, on the shared glyph grid and in the pixel face, so
 * it shows where WebGPU does not. Its red (the eyes) takes the atlas's lit row. The palette is read off a probe styled
 * with the theme's tokens at paint time, so a theme change repaints it.
 */
export function GlyphPortrait({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const [columns, setColumns] = useState(0);
  const [cells, setCells] = useState<PortraitCell[] | null>(null);
  // Read only to repaint when the theme changes.
  const background = useThemeColor("--color-fd-background");

  useEffect(() => {
    const canvas = canvasRef.current;

    if (!canvas) return;

    const observer = new ResizeObserver(() => setColumns(columnsFor(canvas.getBoundingClientRect().width)));
    observer.observe(canvas);

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (columns === 0) return;

    let current = true;

    // The atlas is inked in the pixel face, so the cells wait for it as well as for the picture.
    void Promise.all([portraitCells(columns), document.fonts.load(`16px "${GLYPH_FONT}"`).catch(() => [])]).then(
      ([next]) => {
        if (current) setCells(next);
      },
    );

    return () => {
      current = false;
    };
  }, [columns]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const probe = probeRef.current;
    const context = canvas?.getContext("2d");

    if (!canvas || !probe || !context || !cells || cells.length !== columns * columns) return;

    const cell = Math.round(GLYPH_CELL * Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    const atlas = document.createElement("canvas");

    // Fill the cell vertically so the face stays legible even on a single-density screen.
    inkGlyphAtlas(atlas, cell, glyphPaletteOf(getComputedStyle(probe)), 1.2);
    canvas.width = columns * cell;
    canvas.height = columns * cell;

    for (const [index, { glyph, red }] of cells.entries()) {
      const row = red && glyph !== BLANK_GLYPH ? 1 : 0;
      context.drawImage(
        atlas,
        glyph * cell,
        row * cell,
        cell,
        cell,
        (index % columns) * cell,
        Math.floor(index / columns) * cell,
        cell,
        cell,
      );
    }
  }, [cells, columns, background]);

  return (
    <div aria-hidden="true" className={className}>
      <span
        ref={probeRef}
        className="bg-fd-background text-glyph outline-iris font-pixel pointer-events-none absolute size-0"
      />
      <canvas ref={canvasRef} className="animate-fade-in block aspect-square w-full motion-reduce:animate-none" />
    </div>
  );
}
