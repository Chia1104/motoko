import { useEffect, useRef } from "react";

import { useReducedMotion, useThemeColor } from "../../lib/environment.ts";
import { BLANK_GLYPH, GLYPH_TILES, glyphPaletteOf, inkGlyphAtlas, isShadowGlyph } from "../../lib/glyphs.ts";
import { TIDE_CELL, TIDE_FPS, TIDE_ROWS, tideGlyph } from "../../lib/tide.ts";

const MAX_PIXEL_RATIO = 2;
/** Forces the next frame to repaint a cell whatever it holds. */
const STALE = -1;

/**
 * A tide of glyphs along the foot of the page: swells of the hair's blue whose depths darken to the iris. It steps at
 * `TIDE_FPS`, only while it is on screen, and holds one still frame under reduced motion. Each frame copies only the
 * cells that changed from a glyph atlas inked in the theme's colours.
 */
export function GlyphTide({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const reduceMotion = useReducedMotion();
  // Read only to ink the atlas again when the theme changes.
  const background = useThemeColor("--color-fd-background");

  useEffect(() => {
    const canvas = canvasRef.current;
    const probe = probeRef.current;
    const box = canvas?.parentElement;
    const context = canvas?.getContext("2d");

    if (!canvas || !probe || !box || !context) return;

    const atlas = document.createElement("canvas");
    let columns = 0;
    let cellPixels = 0;
    let drawn = new Int16Array(0);
    let tick = 0;
    let last = 0;
    let frame = 0;
    let visible = false;

    const layout = () => {
      columns = Math.ceil(box.clientWidth / TIDE_CELL);
      cellPixels = Math.round(TIDE_CELL * Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
      canvas.width = columns * cellPixels;
      canvas.height = TIDE_ROWS * cellPixels;
      canvas.style.width = `${columns * TIDE_CELL}px`;
      canvas.style.height = `${TIDE_ROWS * TIDE_CELL}px`;
      inkGlyphAtlas(atlas, cellPixels, glyphPaletteOf(getComputedStyle(probe)));
      drawn = new Int16Array(columns * TIDE_ROWS).fill(STALE);
    };

    const paint = () => {
      for (let row = 0; row < TIDE_ROWS; row++) {
        for (let column = 0; column < columns; column++) {
          const index = row * columns + column;
          const glyph = tideGlyph(column, row, tick);
          const tile = isShadowGlyph(glyph) ? GLYPH_TILES + glyph : glyph;

          if (tile === drawn[index]) continue;

          drawn[index] = tile;

          const x = column * cellPixels;
          const y = row * cellPixels;

          if (glyph === BLANK_GLYPH) {
            context.clearRect(x, y, cellPixels, cellPixels);
          } else {
            context.drawImage(
              atlas,
              (tile % GLYPH_TILES) * cellPixels,
              Math.floor(tile / GLYPH_TILES) * cellPixels,
              cellPixels,
              cellPixels,
              x,
              y,
              cellPixels,
              cellPixels,
            );
          }
        }
      }
    };

    const step = (now: number) => {
      if (now - last >= 1000 / TIDE_FPS) {
        last = now;
        tick++;
        paint();
      }

      frame = requestAnimationFrame(step);
    };

    const run = () => {
      cancelAnimationFrame(frame);

      if (visible && !reduceMotion) frame = requestAnimationFrame(step);
    };

    const resize = new ResizeObserver(() => {
      layout();
      paint();
    });
    const sight = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      run();
    });

    layout();
    paint();
    resize.observe(box);
    sight.observe(box);

    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      sight.disconnect();
    };
  }, [reduceMotion, background]);

  return (
    <div aria-hidden="true" className={`relative overflow-hidden ${className ?? ""}`}>
      {/* Paints nothing; its computed colours are what the glyphs are drawn with. */}
      <span
        ref={probeRef}
        className="bg-fd-background text-glyph outline-iris pointer-events-none absolute size-0 font-mono"
      />
      <canvas ref={canvasRef} className="block" />
    </div>
  );
}
