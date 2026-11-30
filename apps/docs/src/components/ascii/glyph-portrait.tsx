import { useEffect, useRef, useState } from "react";

import { useThemeColor } from "../../lib/environment.ts";
import { BLANK_GLYPH, glyphPaletteOf, inkGlyphAtlas } from "../../lib/glyphs.ts";
import { portraitCells } from "../../lib/portrait.ts";
import type { PortraitCell } from "../../lib/portrait.ts";

export interface GlyphPortraitProps {
  /** Cells along each side. */
  columns?: number;
  className?: string;
}

/**
 * The portrait in glyphs, still: drawn by its darks on a 2D canvas, so it shows where WebGPU does not. Its red (the
 * eyes) takes the atlas's lit row. The palette is read off a probe styled with the theme's tokens at paint time, so a
 * theme change repaints it.
 */
export function GlyphPortrait({ columns = 64, className }: GlyphPortraitProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const [cells, setCells] = useState<PortraitCell[] | null>(null);
  // Read only to repaint when the theme changes.
  const background = useThemeColor("--color-fd-background");

  useEffect(() => {
    let current = true;

    void portraitCells(columns).then((next) => {
      if (current) setCells(next);
    });

    return () => {
      current = false;
    };
  }, [columns]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const probe = probeRef.current;
    const context = canvas?.getContext("2d");

    if (!canvas || !probe || !context || !cells) return;

    const box = canvas.getBoundingClientRect();
    const cell = Math.max(1, Math.round((box.width / columns) * Math.min(window.devicePixelRatio || 1, 2)));
    const atlas = document.createElement("canvas");

    inkGlyphAtlas(atlas, cell, glyphPaletteOf(getComputedStyle(probe)));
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
        className="bg-fd-background text-glyph outline-iris pointer-events-none absolute size-0 font-mono"
      />
      <canvas ref={canvasRef} className="animate-fade-in block aspect-square w-full motion-reduce:animate-none" />
    </div>
  );
}
