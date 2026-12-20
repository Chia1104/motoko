import { useEffect, useEffectEvent, useRef } from "react";
import { effect, frame, frameLoop, init, sampler, surface, target, texture } from "vgpu";
import type { Frame, FrameLoopHandle, Gpu, Target, Texture } from "vgpu";

import { GLYPH_CELL, GLYPH_FONT, glyphMasks } from "../../lib/glyphs.ts";

import cellsShader from "./ascii-cells.wgsl";
import fieldShader from "./ascii-field.wgsl";

export interface AsciiFieldLayerProps {
  /** The picture the glyphs resolve into, its density in red and its own red in green; `null` leaves the noise. */
  picture: ImageData | null;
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

const IMAGE_FADE_MS = 450;
/** The field stops redrawing this long after the reader last moved, scrolled or typed. */
const IDLE_MS = 3000;
/** The face's size against a cell's side: its glyphs stand inside their em, so neighbours keep a gap between them. */
const GLYPH_FONT_SCALE = 1;
/** How far the pointer's trail reaches from its path, in cells. */
const TRAIL_RADIUS = 8;
/** Seconds the pointer's trail takes to fade to about a third. */
const TRAIL_SECONDS = 0.35;
/**
 * The longest step, in seconds, the drift and the trail take between two frames, so the first after a pause does not
 * jump.
 */
const MAX_STEP = 0.1;

/** The picture is an image in the sRGB curve, which the shader samples in linear light, as it picks and inks glyphs. */
const PICTURE_FORMAT = "rgba8unorm-srgb";

const WAKE_EVENTS = ["pointermove", "scroll", "keydown", "touchstart"] as const;

const easeOutCubic = (progress: number) => 1 - (1 - progress) ** 3;

let shared: Promise<Gpu | null> | undefined;

/**
 * One GPU device for every field on the page, asked of the low-power adapter: the fields are decoration, not worth
 * waking a machine's discrete GPU for. `null` where WebGPU is missing.
 */
function sharedGpu(): Promise<Gpu | null> {
  shared ??= init({ powerPreference: "low-power" }).catch(() => null);

  return shared;
}

/** `#rrggbb` as the shader takes a colour, each channel 0 to 1. */
function rgbOf(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1, 7), 16);

  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

/**
 * An image as a texture the shader samples, in `format`. The texture lives as long as the shared device, so its field
 * destroys it.
 */
function textureOf(gpu: Gpu, image: ImageData, format: GPUTextureFormat, label: string): Texture {
  const made = texture(gpu, {
    kind: "2d",
    size: [image.width, image.height],
    format,
    usage: ["texture_binding", "copy_dst"],
    label,
  });

  gpu.gpu.queue.writeTexture({ texture: made.gpu }, image.data, { bytesPerRow: image.width * 4 }, [
    image.width,
    image.height,
  ]);

  return made;
}

/** What a field shows, set from its props and read each frame. */
interface FieldState {
  ink: string;
  lit: string;
  /** How much of the picture covers the noise, 0 to 1. */
  cover: number;
  /** Seconds the noise has drifted. */
  time: number;
}

/**
 * One canvas's field on the shared device, in two passes. The first works out each glyph cell's light, a texel a cell,
 * into two targets that take turns being read and written, so the pointer's trail carries over from frame to frame. The
 * second draws every pixel of a cell from its texel onto the canvas, so the noise is worked out once a cell rather than
 * once a pixel.
 */
function createField(gpu: Gpu, canvas: HTMLCanvasElement, solid: boolean) {
  const view = surface(gpu, canvas, { size: [1, 1], clearColor: [0, 0, 0, 0] });
  const light = effect(gpu, cellsShader, {
    label: "ascii-cells",
    set: { pictureSampler: sampler(gpu, { minFilter: "linear", magFilter: "linear" }) },
  });
  const field = effect(gpu, fieldShader, { label: "ascii-field" });
  // The shader samples a picture either way; this one is black, with no density and no red.
  let picture = textureOf(gpu, new ImageData(1, 1), PICTURE_FORMAT, "ascii-picture");
  let glyphs: Texture | undefined;
  let cells: [Target, Target] | undefined;
  let cell = 0;
  let grid: [number, number] = [1, 1];
  /** Where the pointer is, in cells, and where it was when the trail last drew. */
  let pointer: [number, number] | null = null;
  let drawnPointer: [number, number] | null = null;

  return {
    /** Sizes the canvas to its box: `cellPixels` canvas pixels a glyph cell, which is `GLYPH_CELL` CSS pixels. */
    fit(width: number, height: number, cellPixels: number) {
      const scale = cellPixels / GLYPH_CELL;
      const size: [number, number] = [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
      const across: [number, number] = [Math.ceil(size[0] / cellPixels), Math.ceil(size[1] / cellPixels)];

      view.resize(size);
      grid = [size[0] / cellPixels, size[1] / cellPixels];

      if (cells) {
        for (const half of cells) half.resize(across);
      } else {
        cells = [
          target(gpu, { size: across, format: "rgba16float", label: "ascii-cells" }),
          target(gpu, { size: across, format: "rgba16float", label: "ascii-cells" }),
        ];
      }

      if (cellPixels === cell) return;

      const masks = glyphMasks(cellPixels, GLYPH_FONT_SCALE);

      if (!masks) return;

      glyphs?.destroy();
      glyphs = textureOf(gpu, masks, "rgba8unorm", "ascii-glyphs");
      cell = cellPixels;
    },
    /** A new picture: its density in red, its own red in green. */
    show(image: ImageData) {
      picture.destroy();
      picture = textureOf(gpu, image, PICTURE_FORMAT, "ascii-picture");
    },
    /** The pointer, at a point of the viewport. */
    point(clientX: number, clientY: number) {
      const box = canvas.getBoundingClientRect();

      pointer = [
        ((clientX - box.left) / Math.max(1, box.width)) * grid[0],
        ((clientY - box.top) / Math.max(1, box.height)) * grid[1],
      ];
    },
    /** Encodes a frame into `current`; `step` is the seconds since the last, which the trail fades by. */
    render(current: Frame, state: FieldState, step: number) {
      if (!glyphs || !cells) return;

      const [previous, next] = cells;
      // `point` makes a new position each time, so one that is not the drawn one has moved.
      const moved = pointer !== null && drawnPointer !== null && pointer !== drawnPointer;

      light.set({
        cells: {
          grid,
          time: state.time,
          cover: state.cover,
          tail: drawnPointer ?? [0, 0],
          head: pointer ?? [0, 0],
          radius: TRAIL_RADIUS,
          fade: Math.exp(-step / TRAIL_SECONDS),
          strength: moved ? 1 : 0,
        },
        previous: previous.color,
        picture,
      });
      field.set({
        field: { ink: rgbOf(state.ink), lit: rgbOf(state.lit), cell, solid: solid ? 1 : 0 },
        glyphs,
        cells: next.color,
      });
      current.pass(next, light);
      current.pass(view, field);
      drawnPointer = pointer;
      cells = [next, previous];
    },
    dispose() {
      view.dispose();
      light.dispose();
      field.dispose();
      picture.destroy();
      glyphs?.destroy();
    },
  };
}

type Field = ReturnType<typeof createField>;

/** The field itself, loaded after the page: a static import would put vgpu and the shaders in its first scripts. */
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
  const gpu = useRef<Gpu | null>(null);
  const field = useRef<Field | null>(null);
  const state = useRef<FieldState>({ ink: color, lit, cover: 0, time: 0 });
  const loop = useRef<FrameLoopHandle | null>(null);
  /** When the last frame was drawn while the field ran, to step the drift and the trail by the time that passed. */
  const lastFrame = useRef<number | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** Whether any of the field is on screen; off it, the field neither runs nor wakes. */
  const onScreen = useRef(true);
  const reportReady = useEffectEvent(onReady);
  const reportUnavailable = useEffectEvent(onUnavailable);

  /** Encodes one frame, the drift and the trail stepped by the time since the last one. */
  const render = useEffectEvent((current: Frame) => {
    const now = performance.now();
    const step = lastFrame.current === null ? 0 : Math.min(MAX_STEP, (now - lastFrame.current) / 1000);

    lastFrame.current = now;
    if (animating) state.current.time += step;
    field.current?.render(current, state.current, step);
  });

  /**
   * Draws what changed (a size, a colour, a picture) at once when the loop is not running, as on a field that holds
   * still; a running loop draws it with its next frame.
   */
  const drawOnce = useEffectEvent(() => {
    if (gpu.current && field.current && !loop.current) frame(gpu.current, (current) => render(current));
  });

  const stop = useEffectEvent(() => {
    clearTimeout(idleTimer.current);
    loop.current?.stop();
    loop.current = null;
    lastFrame.current = null;
  });

  /** Runs the field until the reader has been still for `IDLE_MS`, then stops it on its last frame. */
  const wake = useEffectEvent(() => {
    if (!gpu.current || !field.current || !onScreen.current || !animating) return;

    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => stop(), IDLE_MS);
    loop.current ??= frameLoop(gpu.current, (current) => render(current));
  });

  /** Sizes the canvas from the box around it, at no more than `maxDensity` canvas pixels a CSS pixel. */
  const fit = useEffectEvent(() => {
    const box = canvas.current?.parentElement;

    if (!box || !field.current) return;

    const density = Math.min(window.devicePixelRatio || 1, maxDensity);

    field.current.fit(box.clientWidth, box.clientHeight, Math.max(2, Math.round(GLYPH_CELL * density)));
    drawOnce();
    wake();
  });

  const point = useEffectEvent((event: PointerEvent) => {
    if (animating) field.current?.point(event.clientX, event.clientY);
  });

  /** Brings a field that was just made up to the picture it missed while the device and the face loaded. */
  const restore = useEffectEvent(() => {
    if (!field.current || picture === null) return;

    field.current.show(picture);
    state.current.cover = 1;
  });

  useEffect(() => {
    const element = canvas.current;
    const box = element?.parentElement;

    if (!element || !box) return;

    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const observer = new ResizeObserver(() => fit());
    const sight = new IntersectionObserver(([entry]) => {
      onScreen.current = entry?.isIntersecting ?? false;

      if (onScreen.current) wake();
      else stop();
    });

    // The glyphs are drawn in the pixel face once, so it is loaded first.
    void Promise.all([document.fonts.load(`16px "${GLYPH_FONT}"`).catch(() => []), sharedGpu()]).then(([, device]) => {
      if (disposed) return;

      if (!device) {
        reportUnavailable();

        return;
      }

      try {
        field.current = createField(device, element, solid);
      } catch {
        reportUnavailable();

        return;
      }

      gpu.current = device;
      unsubscribe = device.onError(() => reportUnavailable());
      void device.lost.then(() => reportUnavailable());
      restore();
      // Sizes the canvas and draws its first frame.
      fit();
      observer.observe(box);
      sight.observe(box);
      reportReady();
    });

    return () => {
      disposed = true;
      observer.disconnect();
      sight.disconnect();
      stop();
      unsubscribe?.();
      field.current?.dispose();
      field.current = null;
    };
    // `solid` picks the glyphs the field draws with: a change of it is a different field.
  }, [solid]);

  useEffect(() => {
    for (const event of WAKE_EVENTS) window.addEventListener(event, wake, { passive: true });
    window.addEventListener("pointermove", point, { passive: true });

    return () => {
      for (const event of WAKE_EVENTS) window.removeEventListener(event, wake);
      window.removeEventListener("pointermove", point);
    };
  }, []);

  useEffect(() => {
    state.current.ink = color;
    state.current.lit = lit;
    drawOnce();
    wake();
  }, [color, lit]);

  // A new picture starts from nothing, so it develops out of the noise under it; no picture fades out.
  useEffect(() => {
    const instance = field.current;

    if (!instance) return;

    if (picture !== null) instance.show(picture);

    const to = picture === null ? 0 : 1;
    const from = picture === null ? state.current.cover : 0;
    const start = performance.now();

    wake();

    let handle = requestAnimationFrame(function step(now: number) {
      const progress = animating ? Math.min(1, (now - start) / IMAGE_FADE_MS) : 1;

      state.current.cover = from + (to - from) * easeOutCubic(progress);
      drawOnce();
      if (progress < 1) handle = requestAnimationFrame(step);
    });

    return () => cancelAnimationFrame(handle);
  }, [picture, animating]);

  return <canvas ref={canvas} aria-hidden="true" className="block size-full" />;
}
