# @chia1104/motoko-docs

Motoko's docs site: a home page and the docs, on TanStack Start and Fumadocs, prerendered and deployed to Cloudflare
Workers through Void. It is modeled on Solyx's website (`apps/website` in Chia1104/solyx); its look follows the
Chia1104 design system's ruled sheet and hobby mode's ASCII glyphs, in the palette of the portrait in `public/`.

## Content

- The docs are the packages' spec. `content/docs/<package>` holds each package's pages, ordered by its `meta.json`;
  tests cite a page by its title. A change in a package's behaviour updates its pages in the same change.
- The top of the tree is a reader's way in, and holds no spec of its own: the introduction, a quickstart, a page on
  choosing packages, and "Common tasks", which names the call and the page for each thing an app wants to do. A new
  feature of an app's adds its line there.
- The sidebar has three categories, by what the reader is doing, and its switcher shows one at a time. Build defines
  agents and uses them in an app, Run is the runtimes, hosts and stores, and Extend is for the author of a runtime, a
  store or a transport. Each is a root folder, `content/docs/(build)`, `(run)` and `(extend)`, that holds only a
  `meta.json` and its translation. It lists pages by path, such as `../core`, so a page stays in its package's folder and
  its URL names no category. A new package or an author's page adds its line to one of them, and a page belongs to one
  category alone. The switcher opens a category at the first page it lists outside a folder, else at its first
  folder's index, and shows its `icon`, which `src/lib/source.ts` names, and its `description`, in about 24 letters.
  `/llms.txt` lists the pages under them.
- What holds on every runtime is in core's pages, and a runtime's pages say only how that runtime does it and what it
  adds. core's "Approvals" says how an app decides a call, and pi's "Durable approval" how motoko-pi parks it. A
  package's `meta.json` groups its pages by what the reader is doing, with its API page last.
- The pages are written for the developer of an app that uses Motoko. A page leads with what the app calls and
  does, then the behaviour behind it. Settings or outcomes a reader compares go in a table, and a list of more than
  about seven items gets headings. What only the author of a runtime, a host or a store needs, such as a
  conformance suite, goes on its own page, which `(extend)/meta.json` lists and the package's `meta.json` leaves out, as core's
  "Writing a runtime" and pi's "The host contract" do.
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

- A translated page is `name.<locale>.mdx` beside the English one. A sidebar gets a `meta.<locale>.json` only when it
  has words to translate, else the locale shows the English one. A change to an English page updates its translations
  in the same change.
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
- ASCII surfaces (the footer's `GlyphTide`, the `SphereIcon`, and the home page's `GlyphStage` and `PortraitField`) draw
  with the one ramp, cell, face and picture rules of `src/lib/glyphs.ts`.
- An ASCII surface that moves draws only while it is on screen, and holds one frame under reduced motion. A shader
  redraws its whole canvas every frame, so a shader field is an `AsciiField`: it also waits for an idle page, runs only
  while the reader is active, holds still on a device that cannot hover, and shares the page's one GPU device. That
  device lives as long as the page, so a field releases what it made on it when it unmounts.
- Where WebGPU is missing, a field shows nothing, so a picture that matters needs a still fallback on a 2D canvas, as
  `PortraitField` has in `GlyphPortrait`.
