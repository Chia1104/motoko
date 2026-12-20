// The glyph field: each cell's glyph, picked by its light in `ascii-cells.wgsl`, with the picture's own red and the
// pointer's trail lit over it in glyphs of their own on the same grid. The canvas stays transparent between glyphs;
// every colour is premultiplied by its alpha.

struct Field {
  ink: vec3f,
  // The picture's red and the pointer's trail.
  lit: vec3f,
  // Canvas pixels along a cell's side, a whole number.
  cell: f32,
  // 1 inks every glyph in full and leaves the darkest cells blank; 0 inks each glyph as bright as its cell.
  solid: f32,
}

@group(0) @binding(0) var<uniform> field: Field;
// The ramp's glyphs, white on transparent: a tile of `field.cell` pixels each, the blank tile last.
@group(0) @binding(1) var glyphs: texture_2d<f32>;
// Each cell's light, a texel a cell: its brightness in red, the picture's red in green, the trail in blue.
@group(0) @binding(2) var cells: texture_2d<f32>;

// GLYPH_RAMP's length.
const RAMP: f32 = 10.0;
// Below 1, the glyphs lean to the sparse end of the ramp.
const GAMMA: f32 = 0.8;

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
  let light = textureLoad(cells, cell, 0);

  let solid = field.solid > 0.5;
  let base = coverage(glyphOf(light.r, RAMP + field.solid), inner) * select(light.r, 1.0, solid);
  var color = vec4f(field.ink * base, base);

  color = over(color, field.lit, coverage(glyphOf(light.g, RAMP), inner) * light.g);
  color = over(color, field.lit, coverage(glyphOf(light.b, RAMP), inner) * light.b);

  return color;
}
