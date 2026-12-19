// Each glyph cell's light, a texel a cell, which the field draws all of the cell's pixels from: how bright the noise or
// the picture makes the cell in red, the picture's own red in green, and the pointer's trail in blue. The trail is what
// was left of it last frame, faded, and a stroke along the pointer's path since then.
import { fbmPerlin3d } from "@vgpu/wgsl-std/noise/perlin";

struct Cells {
  // Cells across and down, a fraction of one at the far edges.
  grid: vec2f,
  // Seconds the noise has drifted.
  time: f32,
  // How much of the picture covers the noise, 0 to 1.
  cover: f32,
  // Where the pointer was last frame and where it is now, in cells.
  tail: vec2f,
  head: vec2f,
  // How far from the pointer's path its stroke reaches, in cells.
  radius: f32,
  // What is left of last frame's trail, 0 to 1.
  fade: f32,
  // 1 while the pointer moves, 0 when it has not.
  strength: f32,
}

@group(0) @binding(0) var<uniform> cells: Cells;
// Last frame's cells, for the trail they left.
@group(0) @binding(1) var previous: texture_2d<f32>;
// A square: the picture's density in red, its own red in green, in linear light. It covers the field.
@group(0) @binding(2) var picture: texture_2d<f32>;
@group(0) @binding(3) var pictureSampler: sampler;

// Noise features along the field's height, how fast they drift, and the light they spread around.
const NOISE_SCALE: f32 = 3.0;
const NOISE_SPEED: f32 = 0.12;
const NOISE_MIDDLE: f32 = 0.35;
const NOISE_CONTRAST: f32 = 0.8;

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  // A texel's centre is its cell's, in cells.
  let center = position.xy;

  // The square picture spans the field's longer side, centred.
  let fit = (center - cells.grid * 0.5) / max(cells.grid.x, cells.grid.y) + 0.5;
  let sample = textureSampleLevel(picture, pictureSampler, fit, 0.0);

  // Once the picture covers the noise, the noise is not drawn.
  var brightness = sample.r;
  if (cells.cover < 1.0) {
    let drift = fbmPerlin3d(vec3f(center / cells.grid.y * NOISE_SCALE, cells.time * NOISE_SPEED), 3, 2.0, 0.5);
    brightness = mix(saturate(NOISE_MIDDLE + drift * NOISE_CONTRAST), sample.r, cells.cover);
  }

  let left = textureLoad(previous, vec2i(position.xy), 0).b * cells.fade;
  let path = cells.head - cells.tail;
  let along = saturate(dot(center - cells.tail, path) / max(dot(path, path), 1e-4));
  let distance = length(center - (cells.tail + path * along));
  let drawn = cells.strength * (1.0 - smoothstep(0.0, cells.radius, distance));

  return vec4f(brightness, sample.g * cells.cover, max(left, drawn), 1.0);
}
