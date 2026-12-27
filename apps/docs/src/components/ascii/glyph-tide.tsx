import { useEffect, useRef } from "react";

import { useReducedMotion, useThemeColor } from "../../lib/environment.ts";
import { BLANK_GLYPH, GLYPH_CELL, GLYPH_FONT, GLYPH_TILES, inkGlyphAtlas, isShadowGlyph } from "../../lib/glyphs.ts";
import { TIDE_FPS, TIDE_ROWS, tideColumn } from "../../lib/tide.ts";

const MAX_PIXEL_RATIO = 2;
/** Forces the next frame to repaint a cell whatever it holds. */
const STALE = -1;

/**
 * A tide of glyphs along the foot of the page, on the grid and in the face of every ASCII surface: swells of the hair's
 * blue whose depths darken to the iris. It steps at `TIDE_FPS`, only while it is on screen, and holds one still frame
 * under reduced motion. Each frame copies only the cells that changed from a glyph atlas inked in the theme's colours.
 */
export function GlyphTide() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduceMotion = useReducedMotion();
  const paper = useThemeColor("--color-fd-background");
  const ink = useThemeColor("--color-glyph");
  const accent = useThemeColor("--color-iris");

  useEffect(() => {
    const canvas = canvasRef.current;
    const box = canvas?.parentElement;
    const context = canvas?.getContext("2d");

    if (!canvas || !box || !context || !paper || !ink || !accent) return;

    const atlas = document.createElement("canvas");
    let disposed = false;
    let columns = 0;
    let cellPixels = 0;
    let drawn = new Int16Array(0);
    let tick = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    let visible = false;

    const layout = () => {
      columns = Math.ceil(box.clientWidth / GLYPH_CELL);
      cellPixels = Math.round(GLYPH_CELL * Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
      canvas.width = columns * cellPixels;
      canvas.height = TIDE_ROWS * cellPixels;
      canvas.style.width = `${columns * GLYPH_CELL}px`;
      canvas.style.height = `${TIDE_ROWS * GLYPH_CELL}px`;
      inkGlyphAtlas(atlas, cellPixels, { paper, ink, accent });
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
          context.drawImage(
            atlas,
            (tile % GLYPH_TILES) * cellPixels,
            Math.floor(tile / GLYPH_TILES) * cellPixels,
            cellPixels,
            cellPixels,
            column * cellPixels,
            row * cellPixels,
            cellPixels,
            cellPixels,
          );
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
  }, [reduceMotion, paper, ink, accent]);

  return (
    <div aria-hidden="true" className="relative overflow-hidden">
      <canvas ref={canvasRef} className="block" />
    </div>
  );
}
