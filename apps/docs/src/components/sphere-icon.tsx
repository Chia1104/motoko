import { SPHERE_CELL, SPHERE_CELLS, sphereGlyphs } from "../lib/sphere.ts";

const SIZE = SPHERE_CELLS * SPHERE_CELL;
const GLYPHS = sphereGlyphs();

/**
 * The site's icon in the header: the ASCII sphere, drawn as text so it is sharp at any density and takes the theme's
 * colours, the hair's blue on its lit side and the iris in its shadow.
 */
export function SphereIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      aria-hidden="true"
      className={`shrink-0 font-mono font-semibold ${className ?? ""}`}
      fontSize={SPHERE_CELL * 0.9}
      textAnchor="middle"
      dominantBaseline="central"
    >
      {GLYPHS.map(({ glyph, x, y, shadow }) => (
        <text key={`${x},${y}`} x={x} y={y} className={shadow ? "fill-iris" : "fill-glyph"}>
          {glyph}
        </text>
      ))}
    </svg>
  );
}
