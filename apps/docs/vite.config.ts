import { glob } from "node:fs/promises";
import { join } from "node:path";

import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { wgslVitePlugin } from "@vgpu/wgsl/loader-vite";
import react from "@vitejs/plugin-react";
import { createGetUrl, getSlugs } from "fumadocs-core/source";
import { fumadocsMdx } from "fumadocs-mdx/vite";
import { defineConfig } from "vite-plus";
import { voidPlugin } from "void";

import { Locale, localePath } from "./src/lib/locale.ts";

const docsUrl = createGetUrl("/docs");

const docsDir = join(import.meta.dirname, "content/docs");

// The crawler only follows links, and the language switcher is a button, so every page in every locale is listed
// for the prerender. A translated page is `name.<locale>.mdx`, whose URL takes the locale's prefix. Each English page
// also has its Markdown for agents at its URL with `.md` added, which `/llms.txt` links.
const pages: { path: string }[] = [
  { path: "/api/pages" },
  { path: "/api/search" },
  { path: "/icon.svg" },
  { path: "/llms.txt" },
];

for (const locale of Object.values(Locale)) pages.push({ path: localePath(locale, "/") });

for await (const file of glob("**/*.mdx", { cwd: docsDir })) {
  const [, name, locale] = /^(.+?)(?:\.([a-z]{2}-[A-Z]{2}))?\.mdx$/.exec(file) ?? [];
  const url = docsUrl(getSlugs(`${name}.mdx`));

  pages.push({ path: locale ? `/${locale}${url}` : url });
  if (!locale) pages.push({ path: `${url}.md` });
}

export default defineConfig({
  // Fumadocs reads its content from the root, which the prerender's preview server does not pass on.
  root: import.meta.dirname,
  plugins: [
    fumadocsMdx(),
    // The glyph fields' shaders, prepared at build time so the browser never loads vgpu's WGSL parser.
    wgslVitePlugin(),
    // Tests run in Node; the plugin would move them into the Workers runtime, which they do not need.
    !process.env.VITEST && voidPlugin(),
    // Every page's assets reach the client build, since each is prerendered and hydrated, and Void refuses a Worker
    // that carries an image. The Cloudflare plugin turns emitting on for the Worker, and only a hook after it turns
    // that off.
    {
      name: "motoko-docs:server-emits-no-assets",
      configEnvironment: (name) => (name === "ssr" ? { build: { emitAssets: false } } : undefined),
    },
    tailwindcss(),
    tanstackStart({
      prerender: { enabled: true, crawlLinks: true, failOnError: true },
      pages,
    }),
    react(),
  ],
  environments: {
    // The Workers runtime bundles server dependencies ahead of time; found on the first request instead, Fumadocs'
    // MDX runtime reloads the server mid-render and splits React in two.
    ssr: { optimizeDeps: { include: ["fumadocs-mdx/runtime/macro"] } },
  },
  resolve: {
    // As Fumadocs' own Vite 8 examples do: tslib's ES module build, not its CommonJS entry.
    alias: { tslib: "tslib/tslib.es6.js" },
  },
  run: {
    tasks: {
      // The TypeScript 7 compiler reads the sources from a native process the task runner does not trace, so a
      // cached run would replay a pass after the sources changed.
      typecheck: { command: "tsc -p tsconfig.json", cache: false },
      // The prerender runs on Miniflare, which keeps its local state under .void and caches request metadata under
      // node_modules/.mf, and the Cloudflare plugin points Wrangler at the build from .wrangler; none is a source.
      build: {
        command: "vp build",
        cache: {
          input: [{ auto: true }, "!.void/**", "!.wrangler/**", "!node_modules/.mf/**"],
          output: [{ auto: true }, "!.void/**", "!node_modules/.mf/**"],
        },
      },
      // Void builds the site itself before it uploads, and a deploy is never replayed from a cache. A fresh
      // checkout has no saved target, so the platform is named.
      deploy: { command: "void deploy --platform cloudflare", cache: false },
    },
  },
});
