import { useEffect, useEffectEvent, useRef } from "react";
import { createShader, createSharedDevice } from "shaders/js";
import type { PresetConfig, ShaderInstance } from "shaders/js";

import { GLYPH_CELL, GLYPH_FONT, GLYPH_RAMP } from "../../lib/glyphs.ts";
import type { PortraitImages } from "../../lib/portrait.ts";

export interface AsciiFieldLayerProps {
  /** The pictures the glyphs resolve into, bright where they should be dense; `null` leaves the noise. */
  picture: PortraitImages | null;
  /** `#rrggbb` the glyphs are inked in. */
  color: string;
  /** `#rrggbb` the picture's own red and the glyphs under the pointer are lit in. */
  lit: string;
  /**
   * Inks every glyph in full, whatever its cell's brightness, and leaves the darkest cells blank: for a picture, which
   * the field's own shading, each glyph as bright as its cell, would fade.
   */
  solid: boolean;
  /** Most canvas pixels drawn per CSS pixel, however dense the screen. */
  maxDensity: number;
  animating: boolean;
  onReady: () => void;
  onUnavailable: () => void;
}

const Layer = {
  /** Everything the glyphs are picked from; hidden, because only its glyphs are used. */
  Glyphs: "glyphs",
  Noise: "noise",
  Image: "image",
  /** The picture's own red, picked into glyphs of its own on the same grid. */
  Red: "red",
  RedImage: "red-image",
  /** The pointer's trail, picked into glyphs of its own. */
  Lit: "lit",
  Trail: "trail",
  /** The three glyph grids, which keep one cell size. */
  Glyph: "glyph",
  RedGlyph: "red-glyph",
  LitGlyph: "lit-glyph",
  Ink: "ink",
  RedInk: "red-ink",
  LitInk: "lit-ink",
} as const;

/** Below 1, the glyphs lean to the sparse end of the ramp. */
const GAMMA = 0.8;
/** The height the library measures a glyph cell against: a cell is `cellSize` pixels of a canvas this tall. */
const REFERENCE_HEIGHT = 1080;

/**
 * The library's cell size for a box this tall, so a glyph cell is `GLYPH_CELL` CSS pixels whatever the box: the library
 * scales its cell with the canvas, and the canvas with the box.
 */
const cellSizeFor = (boxHeight: number) => (GLYPH_CELL * REFERENCE_HEIGHT) / Math.max(1, boxHeight);

const IMAGE_FADE_MS = 450;
/** The field stops redrawing this long after the reader last moved, scrolled or typed. */
const IDLE_MS = 3000;
/** The library multiplies a size by the device pixel ratio, up to this, before allocating. */
const LIBRARY_MAX_PIXEL_RATIO = 2;
/** A layer needs some image from the start; mounting one later recompiles the shader. */
const BLANK_IMAGE = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

const WAKE_EVENTS = ["pointermove", "scroll", "keydown", "touchstart"] as const;

const easeOutCubic = (progress: number) => 1 - (1 - progress) ** 3;

let gpu: ReturnType<typeof createSharedDevice> | undefined;

/**
 * One GPU device for every field on the page, asked of the low-power adapter: the fields are decoration, not worth
 * waking a machine's discrete GPU for. `null` where WebGPU is missing, and the library then picks for itself.
 */
function sharedGpu() {
  gpu ??= createSharedDevice({ powerPreference: "low-power" }).catch(() => null);

  return gpu;
}

/**
 * Glyphs picked from what is under them in the group, in the site's self-hosted pixel face: the library would fetch its
 * default face from Google Fonts. It draws the darkest cells with the last character, so a ramp ending on a space
 * leaves them blank, as the design system's pictures do.
 */
const glyphsOf = (id: string, cellSize: number, characters: string) => ({
  type: "Ascii",
  id,
  props: { characters, cellSize, gamma: GAMMA, fontFamily: GLYPH_FONT },
});

const pictureOf = (id: string) => ({
  type: "ImageTexture",
  id,
  props: { url: BLANK_IMAGE, objectFit: "cover", visible: false, opacity: 0 },
});

/**
 * One flat colour, shown where a hidden group's glyphs are: by their brightness, so each glyph is as strong as its
 * cell, or by their alpha, so every glyph is solid.
 */
const inkOf = (id: string, mask: string, maskType: "luminance" | "alpha") => ({
  type: "SolidColor",
  id,
  // `restore` inks it once the shader is built; the colour is not part of its structure.
  props: { color: "#ffffff", maskSource: mask, maskType },
});

/**
 * As `@chia/shaders`' field: glyphs are picked from a hidden group, and they mask one flat colour, so the canvas is
 * transparent between glyphs and needs no blend mode over the page. The picture's red and the pointer's trail are each
 * picked into glyphs of their own, on the same grid, masking the lit colour over the first.
 */
const presetOf = ({
  cellSize,
  solid,
  animating,
}: Pick<AsciiFieldLayerProps, "solid" | "animating"> & { cellSize: number }): PresetConfig => ({
  components: [
    {
      type: "Group",
      id: Layer.Glyphs,
      props: { visible: false },
      children: [
        {
          type: "FractalNoise",
          id: Layer.Noise,
          props: { colorA: "#000000", colorB: "#ffffff", octaves: 3, contrast: 0.6, speed: animating ? 0.12 : 0 },
        },
        pictureOf(Layer.Image),
        glyphsOf(Layer.Glyph, cellSize, solid ? `${GLYPH_RAMP} ` : GLYPH_RAMP),
      ],
    },
    inkOf(Layer.Ink, Layer.Glyphs, solid ? "alpha" : "luminance"),
    {
      type: "Group",
      id: Layer.Red,
      props: { visible: false },
      children: [pictureOf(Layer.RedImage), glyphsOf(Layer.RedGlyph, cellSize, GLYPH_RAMP)],
    },
    inkOf(Layer.RedInk, Layer.Red, "luminance"),
    {
      type: "Group",
      id: Layer.Lit,
      props: { visible: false },
      children: [
        {
          type: "CursorTrail",
          id: Layer.Trail,
          props: { colorA: "#ffffff", colorB: "#9a9a9a", radius: 0.6, length: 0.7, visible: animating },
        },
        glyphsOf(Layer.LitGlyph, cellSize, GLYPH_RAMP),
      ],
    },
    inkOf(Layer.LitInk, Layer.Lit, "luminance"),
  ],
});

/** The field itself, loaded after the page: a static import would put the whole shader runtime in its first scripts. */
export default function AsciiFieldLayer({
  picture,
  color,
  lit,
  solid,
  maxDensity,
  animating,
  onReady,
  onUnavailable,
}: AsciiFieldLayerProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const shader = useRef<ShaderInstance | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** Opacity of the picture's layers, kept across fades so one can start where the last stopped. */
  const opacity = useRef(0);
  /** Whether any of the field is on screen; off it, the field neither runs nor wakes. */
  const onScreen = useRef(true);
  const reportReady = useEffectEvent(onReady);
  const reportUnavailable = useEffectEvent(onUnavailable);

  /** Runs the field until the reader has been still for `IDLE_MS`, then stops it on its last frame. */
  const wake = useEffectEvent(() => {
    const instance = shader.current;

    if (!instance || !animating || !onScreen.current) return;

    instance.resume();
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => instance.pause(), IDLE_MS);
  });

  /**
   * Sizes the buffer from the box around the canvas. `resize` also writes the size it is given onto the canvas's own
   * style, so the canvas is stretched back over the box afterwards and never measured itself.
   */
  const fit = useEffectEvent(() => {
    const element = canvas.current;
    const box = element?.parentElement;

    if (!element || !box || !shader.current) return;

    const screenRatio = window.devicePixelRatio || 1;
    // The library multiplies what it is given by its own ratio; dividing by it leaves `maxDensity`.
    const scale = Math.min(screenRatio, maxDensity) / Math.min(screenRatio, LIBRARY_MAX_PIXEL_RATIO);

    shader.current.resize(box.clientWidth * scale, box.clientHeight * scale);
    element.style.width = "100%";
    element.style.height = "100%";

    const cellSize = cellSizeFor(box.clientHeight);

    for (const glyphs of [Layer.Glyph, Layer.RedGlyph, Layer.LitGlyph]) shader.current.update(glyphs, { cellSize });
  });

  const inks = useEffectEvent(() => {
    shader.current?.update(Layer.Ink, { color });
    shader.current?.update(Layer.RedInk, { color: lit });
    shader.current?.update(Layer.LitInk, { color: lit });
  });

  /** The picture at `value` opacity; once it is opaque, the noise under it is hidden and no longer drawn. */
  const show = (instance: ShaderInstance, value: number) => {
    instance.update(Layer.Image, { opacity: value, visible: value > 0 });
    instance.update(Layer.RedImage, { opacity: value, visible: value > 0 });
    instance.update(Layer.Noise, { visible: value < 1 });
  };

  /** Brings a shader that was just built up to the props it missed while it compiled. */
  const restore = useEffectEvent(() => {
    const instance = shader.current;

    inks();

    if (!instance || picture === null) return;

    opacity.current = 1;
    instance.update(Layer.Image, { url: picture.density });
    instance.update(Layer.RedImage, { url: picture.red });
    show(instance, 1);
  });

  useEffect(() => {
    const element = canvas.current;
    const box = element?.parentElement;

    if (!element || !box) return;

    let disposed = false;
    const observer = new ResizeObserver(() => fit());
    const sight = new IntersectionObserver(([entry]) => {
      onScreen.current = entry?.isIntersecting ?? false;

      if (onScreen.current) {
        wake();
      } else {
        clearTimeout(idleTimer.current);
        shader.current?.pause();
      }
    });

    // The library draws its glyph atlas once, so the face it draws with is loaded first.
    void Promise.all([document.fonts.load(`64px "${GLYPH_FONT}"`).catch(() => []), sharedGpu()])
      .then(([, device]) =>
        disposed
          ? null
          : createShader(element, presetOf({ cellSize: cellSizeFor(box.clientHeight), solid, animating }), {
              // Sizing and pausing are done here, at a lower density, on the reader's activity and the field's sight.
              observeElement: false,
              disableTelemetry: true,
              gpu: device ?? undefined,
              onReady: () => reportReady(),
              onError: () => reportUnavailable(),
            }),
      )
      .then((instance) => {
        if (!instance) return;

        if (disposed) {
          instance.destroy();

          return;
        }

        if (instance.getFailureReason() !== null) {
          reportUnavailable();

          return;
        }

        shader.current = instance;
        fit();
        observer.observe(box);
        sight.observe(box);
        restore();
        wake();
      });

    return () => {
      disposed = true;
      observer.disconnect();
      sight.disconnect();
      clearTimeout(idleTimer.current);
      shader.current?.destroy();
      shader.current = null;
    };
    // The preset is the shader's structure: a change to any of these is a different shader.
  }, [solid, animating]);

  useEffect(() => {
    for (const event of WAKE_EVENTS) window.addEventListener(event, wake, { passive: true });

    return () => {
      for (const event of WAKE_EVENTS) window.removeEventListener(event, wake);
    };
  }, []);

  useEffect(() => {
    inks();
    wake();
  }, [color, lit]);

  // A new picture starts from nothing, so it develops out of the noise under it; no picture fades out.
  useEffect(() => {
    const instance = shader.current;

    if (!instance) return;

    const target = picture === null ? 0 : 1;
    const from = picture === null ? opacity.current : 0;

    if (picture !== null) {
      instance.update(Layer.Image, { url: picture.density });
      instance.update(Layer.RedImage, { url: picture.red });
    }

    wake();

    const start = performance.now();
    let frame = requestAnimationFrame(function step(now: number) {
      const progress = animating ? Math.min(1, (now - start) / IMAGE_FADE_MS) : 1;
      opacity.current = from + (target - from) * easeOutCubic(progress);
      show(instance, opacity.current);

      if (progress < 1) frame = requestAnimationFrame(step);
    });

    return () => cancelAnimationFrame(frame);
  }, [picture, animating]);

  return <canvas ref={canvas} aria-hidden="true" className="block size-full" />;
}
