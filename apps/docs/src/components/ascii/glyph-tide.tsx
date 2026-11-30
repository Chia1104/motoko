import { useEffect, useRef } from "react";

import { useReducedMotion, useThemeColor } from "../../lib/environment.ts";
import {
  BLANK_GLYPH,
  GLYPH_FONT,
  GLYPH_TILES,
  glyphPaletteOf,
  inkGlyphAtlas,
  isShadowGlyph,
} from "../../lib/glyphs.ts";
import { TIDE_CELL, TIDE_FPS, TIDE_ROWS, tideColumn } from "../../lib/tide.ts";

const MAX_PIXEL_RATIO = 2;
/** Forces the next frame to repaint a cell whatever it holds. */
const STALE = -1;

/**
 * A tide of glyphs along the foot of the page, on the grid and in the face of every ASCII surface: swells of the hair's
 * blue whose depths darken to the iris. It steps at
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
    let disposed = false;
    let columns = 0;
    let cellPixels = 0;
    let drawn = new Int16Array(0);
    let tick = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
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
      for (let column = 0; column < columns; column++) {
        const glyphs = tideColumn(column, tick);

        for (let row = 0; row < TIDE_ROWS; row++) {
          const index = row * columns + column;
          const glyph = glyphs[row] ?? BLANK_GLYPH;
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

    const step = () => {
      // A hidden tab still runs its timers, if slowly; there is no one to draw for.
      if (document.hidden) return;

      tick++;
      paint();
    };

    // A timer at the tide's own rate, rather than a frame callback that wakes at the screen's 60 or 120 a second only
    // to find most of those frames are not yet due.
    const run = () => {
      clearInterval(timer);
      timer = visible && !reduceMotion ? setInterval(step, 1000 / TIDE_FPS) : undefined;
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
    // The atlas is inked in the pixel face, which may still be loading; it is inked again once it has.
    void document.fonts
      .load(`16px "${GLYPH_FONT}"`)
      .catch(() => [])
      .then(() => {
        if (disposed) return;

        layout();
        paint();
      });

    return () => {
      disposed = true;
      clearInterval(timer);
      resize.disconnect();
      sight.disconnect();
    };
  }, [reduceMotion, background]);

  return (
    <div aria-hidden="true" className={`relative overflow-hidden ${className ?? ""}`}>
      {/* Paints nothing; its computed colours are what the glyphs are drawn with. */}
      <span
        ref={probeRef}
        className="bg-fd-background text-glyph outline-iris font-pixel pointer-events-none absolute size-0"
      />
      <canvas ref={canvasRef} className="block" />
    </div>
  );
}
