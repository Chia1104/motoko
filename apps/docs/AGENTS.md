# @chia1104/motoko-docs

Motoko's docs site: a home page and the docs, on TanStack Start and Fumadocs, prerendered and deployed to Cloudflare
Workers through Void. It is modeled on Solyx's website (`apps/website` in Chia1104/solyx); its look follows the
Chia1104 design system's ruled sheet and hobby mode's ASCII glyphs, in the palette of the portrait in `public/`.

## Content

- The docs are the packages' spec. `content/docs/<package>` holds each package's pages, ordered by its `meta.json`;
  tests cite a page by its title. A change in a package's behaviour updates its pages in the same change.
- The top of the tree is a reader's way in, and holds no spec of its own: the introduction, a quickstart and a page on
  choosing packages, each pointing into the packages' pages. `content/docs/meta.json` groups the packages under
  separators: the contract, the runtimes, hosts and stores, the browser.
- The pages are written for the developer of an app that uses Motoko. A page leads with what the app calls and
  does, then the behaviour behind it. What only the author of a runtime, a host or a store needs, such as a
  conformance suite, goes on its own page after a separator in the package's `meta.json`, as core's "Writing a
  runtime" and pi's "The host contract" do.
- Prose keeps one idea to a sentence, names the actor, and calls one thing by one name. A colon comes only before a
  list or an example, never between two clauses, and nothing stands in for a dash.
- A package's index page says what the package is, installs it, lists its entries and shows its usage. Every page has
  a `description`, one plain sentence of what it covers. Pages refer to each other by link, never by "see the README"
  or "below" for another page.
- A usage example is a file in the package's `examples/`, which the package typechecks; a page embeds it with
  `<include meta='title="examples/<file>"'>../../../../../packages/<package>/examples/<file></include>`, never a copy.
- A page may use only the MDX components `src/components/mdx.tsx` registers, plus `include`, and each for its job: an
  install command is an `npm` code block, which shows every package manager's; `TypeTable` lists an options object, a
  line per option, with the behaviour in prose where search finds it; `Callout` (`warn`) marks what loses data, opens
  a hole or breaks if missed; `Tabs` hold alternatives, such as one store or the other; `Steps` a procedure the reader
  follows; `Files` a layout on disk; `Cards` the pages an index leads to. A table stays a table. Prose escapes `{`,
  `}` and `<` outside code. The formatter leaves code blocks as written.

## Boundaries

- Every page is prerendered into the build, so a route that needs a server per request does not belong here. A loader
  reads what it needs where it runs, in the browser on client-side navigation, never through a server function.
  fumadocs-mdx gives the browser only the pages' compiled content, so the docs route finds a page and its sidebar in
  `/api/pages`, which it downloads once, and search downloads the index `/api/search` exports and runs in the browser.
  Both are prerendered into files.
- Agents read the docs as Markdown. `/llms.txt` lists every English page, and a page's Markdown is its URL with `.md`
  added (`/docs.md` for the introduction). `src/lib/llms.ts` compiles the English pages a second time with their
  Markdown, `<include>`d examples inlined, and only those server routes import it, so no page the browser loads carries
  the Markdown. `/{-$lang}/docs/$` leaves a path ending in `.md` to `/docs/{$}.md`, which it would otherwise match
  first. `skills/motoko` links these URLs, and `test/skill.test.ts` checks every page and heading it names.
- The site builds on Void, which needs Node 24.22 or later, so CI builds and tests it only on the Node 26 leg.
  `void.config.ts` holds the Worker's settings, including its one domain `motoko.chia1104.dev`; `void.lock.json`,
  which pins the account and the Worker, is committed beside it. Every push to `main` that changes what the site is
  built from deploys it (`.github/workflows/docs.yml`).
- Every deploy checks the new version through the domain itself (`/__void/ready`), from CI's cloud network. The
  `chia1104.dev` zone challenges datacenter networks on its other hosts, so this host stays exempt from that rule, or
  every deploy from CI is refused and rolled back.

## Locales

The site is in English and Traditional Chinese (`zh-TW`). `src/lib/locale.ts` lists the locales. English keeps the
site's own paths, and every other locale is the path's first segment (`/{-$lang}`). `vite.config.ts` lists every page
in every locale for the prerender. A locale needs its catalog in `src/locales` and its entry in `src/lib/i18n.ts`,
with Fumadocs' own words, which fumadocs-ui ships no preset for in Chinese.

- A translated page is `name.<locale>.mdx` beside the English one, and a translated sidebar is `meta.<locale>.json`.
  A change to an English page updates its translations in the same change.
- Each heading ends with the English heading's id (`## 標題 [#english-id]`). Links stay as the English page has them,
  `/docs/...` with the same anchors, and the `a`, `Card` and `TypeTable` of `src/components/mdx.tsx` add the locale.
  `<include>` lines and code stay as they are, and a line of prose never starts with `import` or `export`, which MDX
  reads as a module statement.
- The terms in the root AGENTS.md's Words, the names of the code, and terms such as run, cursor and lease stay in
  English in the Chinese pages, which use Taiwan's vocabulary and full-width punctuation, with a space between Chinese
  and Latin text. Chinese prose is never hard-wrapped, since a line break inside a paragraph shows as a space.

## Look

- The look is a pixel screen's. `src/styles/app.css` sets the palette as Fumadocs' `fd` tokens: watercolour paper,
  navy ink, the hair's blue as the one hue (`primary`), and the eyes' red for what is lit or in shadow (`iris`: focus,
  the glyphs under the pointer, the dense half of every ASCII surface).
- No corner is rounded: one rule outside every layer zeroes them all, Fumadocs' included. Shadows are solid offsets
  with no blur, display type (the wordmark, `h1` to `h3`) is Geist Pixel at its one weight, never synthesized bold,
  and changes snap or step (`steps()`) rather than ease. Separate things with hairlines; add no hatching or gradients.
- The home and status pages are a ruled sheet (`src/components/sheet.tsx`): one column between hairline rails, and
  panels closed by hairlines bled to the viewport's edges, a gap between them.
- The footer ends in `GlyphTide`, swells of glyphs the width of the viewport (`src/lib/tide.ts`): blue at their crests,
  the iris in their depths. It steps at 8 frames a second on a 2D canvas, only while on screen, and holds one frame
  under reduced motion.
- ASCII surfaces draw with one ramp, `80o();:~-.`, and the picture rules in `src/lib/glyphs.ts`, ported from
  `@chia/shaders`: a picture is drawn by its darks (darkness rank, density = darkness^1.5, blank under 0.06). They
  share one grid, `GLYPH_CELL` CSS pixels a cell, and one face, Geist Pixel (`GLYPH_FONT`): a shader field sizes its
  canvas so a cell is a whole number of canvas pixels and inks its glyph masks in the face, as the 2D surfaces ink
  their atlases.
- The site's icon is an ASCII sphere lit from the upper left (`src/lib/sphere.ts`): the hair's blue on its lit side and
  the iris on its shadow, the dense half of the ramp. The header draws it inline (`SphereIcon`) and `/icon.svg`, the
  favicon, is prerendered from the same glyphs; the favicon carries the two tokens itself, held to the stylesheet's by
  a test.
- The home page has two glyph fields from `AsciiField`, each drawn with vgpu in two passes. The first
  (`ascii-cells.wgsl`) works out each cell's light, a texel a cell, from the noise or the picture, with the picture's
  red and the pointer's trail, into two cell-sized targets that take turns, so the trail carries over. The second
  (`ascii-field.wgsl`) inks every pixel of the canvas from its cell's texel, picking the cell's glyph and lighting the
  red and the trail over it. It picks and inks glyphs in linear light: the picture is an sRGB texture, so a middle grey
  takes a sparse glyph, faintly. `GlyphStage`, as the hobby mode's stage, is fixed behind the whole page in the stage's
  lighter glyph tone, and the sheet and the footer stand on paper over it, so it shows down both sides and above; the
  pointer's trail is lit in the iris. `PortraitField` draws the portrait in solid glyphs (an alpha mask, the darkest
  cells blank) on a dense grid, with only its eyes in the iris; where WebGPU is missing the still `GlyphPortrait`, drawn
  on a 2D canvas, stays in its place.
- A shader redraws the whole canvas every frame, so the fields run only when they show something new. They load once the
  page is idle, share one GPU device asked of the low-power adapter, run only while the reader is active and while they
  are on screen, and hold still under reduced motion and on a device that cannot hover. The noise is worked out once a
  cell rather than once a pixel, and a picture's field stops working it out once the picture covers it. The stage mounts
  only from 72rem, where its sides show past the 64rem column. The tide steps on a timer at its own 8 frames a second.
- The shared device lives as long as the page, so each field releases what it made on it when it unmounts: its
  surface, effects and textures. Its cells' targets are vgpu's `target()`s, which nothing else holds, rather than
  `pingPong()`, whose halves the device keeps until it is disposed. vgpu also installs its Node adapter on Dawn
  (`webgpu`), whose install scripts `pnpm-workspace.yaml` leaves unrun.
