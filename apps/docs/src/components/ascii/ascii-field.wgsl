// The glyph field: noise that drifts, or a picture, drawn in the ramp's glyphs on a grid of square cells, with the
// picture's own red and the pointer's trail lit over it in glyphs of their own on the same grid. The canvas stays
// transparent between glyphs; every colour is premultiplied by its alpha.
import { fbmPerlin3d } from "@vgpu/wgsl-std/noise/perlin";

struct Field {
  ink: vec3f,
  // The picture's red and the pointer's trail.
  lit: vec3f,
  // Cells across and down, a fraction of one at the far edges.
  grid: vec2f,
  // Canvas pixels along a cell's side, a whole number.
  cell: f32,
  // Seconds the noise has drifted.
  time: f32,
  // How much of the picture covers the noise, 0 to 1.
  cover: f32,
  // 1 inks every glyph in full and leaves the darkest cells blank; 0 inks each glyph as bright as its cell.
  solid: f32,
}

@group(0) @binding(0) var<uniform> field: Field;
// The ramp's glyphs, white on transparent: a tile of `field.cell` pixels each, the blank tile last.
@group(0) @binding(1) var glyphs: texture_2d<f32>;
// A square: the picture's density in red, its own red in green, in linear light. It covers the field.
@group(0) @binding(2) var picture: texture_2d<f32>;
@group(0) @binding(3) var pictureSampler: sampler;
// The pointer's trail, a texel a cell.
@group(0) @binding(4) var trail: texture_2d<f32>;

// GLYPH_RAMP's length.
const RAMP: f32 = 10.0;
// Below 1, the glyphs lean to the sparse end of the ramp.
const GAMMA: f32 = 0.8;
// Noise features along the field's height, how fast they drift, and the light they spread around.
const NOISE_SCALE: f32 = 3.0;
const NOISE_SPEED: f32 = 0.12;
const NOISE_MIDDLE: f32 = 0.35;
const NOISE_CONTRAST: f32 = 0.8;

// The ramp's glyph for a cell this bright, the densest for the brightest: of `tiles` glyphs, so a ramp with the blank
// after it leaves the darkest cells blank.
fn glyphOf(brightness: f32, tiles: f32) -> i32 {
  return i32(round((1.0 - pow(brightness, GAMMA)) * (tiles - 1.0)));
}

// How much of the pixel at `inner` in its cell the glyph covers.
fn coverage(glyph: i32, inner: vec2i) -> f32 {
  return textureLoad(glyphs, vec2i(glyph * i32(field.cell) + inner.x, inner.y), 0).a;
}

fn over(below: vec4f, color: vec3f, alpha: f32) -> vec4f {
  return vec4f(color * alpha, alpha) + below * (1.0 - alpha);
}

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let size = i32(field.cell);
  let pixel = vec2i(position.xy);
  let cell = pixel / size;
  let inner = pixel - cell * size;
  let center = vec2f(cell) + 0.5;

  // The square picture spans the field's longer side, centred.
  let fit = (center - field.grid * 0.5) / max(field.grid.x, field.grid.y) + 0.5;
  let sample = textureSampleLevel(picture, pictureSampler, fit, 0.0);

  // Once the picture covers the noise, the noise is not drawn.
  var brightness = sample.r;
  if (field.cover < 1.0) {
    let drift = fbmPerlin3d(vec3f(center / field.grid.y * NOISE_SCALE, field.time * NOISE_SPEED), 3, 2.0, 0.5);
    brightness = mix(saturate(NOISE_MIDDLE + drift * NOISE_CONTRAST), sample.r, field.cover);
  }

  let solid = field.solid > 0.5;
  let base = coverage(glyphOf(brightness, RAMP + field.solid), inner) * select(brightness, 1.0, solid);
  var color = vec4f(field.ink * base, base);

  let red = sample.g * field.cover;
  color = over(color, field.lit, coverage(glyphOf(red, RAMP), inner) * red);

  let lit = textureLoad(trail, cell, 0).r;
  color = over(color, field.lit, coverage(glyphOf(lit, RAMP), inner) * lit);

  return color;
}
