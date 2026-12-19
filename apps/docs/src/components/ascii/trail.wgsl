// The pointer's trail, a texel a glyph cell: what was left of it last frame, faded, and a stroke along the pointer's
// path since then.

struct Stroke {
  // Where the pointer was last frame and where it is now, in cells.
  tail: vec2f,
  head: vec2f,
  // How far from the path the stroke reaches, in cells.
  radius: f32,
  // What is left of last frame's trail, 0 to 1.
  fade: f32,
  // 1 while the pointer moves, 0 when it has not.
  strength: f32,
}

@group(0) @binding(0) var<uniform> stroke: Stroke;
@group(0) @binding(1) var previous: texture_2d<f32>;

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let left = textureLoad(previous, vec2i(position.xy), 0).r * stroke.fade;
  let path = stroke.head - stroke.tail;
  let along = saturate(dot(position.xy - stroke.tail, path) / max(dot(path, path), 1e-4));
  let distance = length(position.xy - (stroke.tail + path * along));
  let drawn = stroke.strength * (1.0 - smoothstep(0.0, stroke.radius, distance));

  return vec4f(max(left, drawn), 0.0, 0.0, 1.0);
}
