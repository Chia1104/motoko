import { defineConfig } from "void/config";

export default defineConfig({
  target: "cloudflare",
  head: {
    title: "Motoko on Cloudflare",
    htmlAttrs: { lang: "en" },
    meta: [{ charset: "utf-8" }, { name: "viewport", content: "width=device-width, initial-scale=1" }],
  },
  worker: {
    compatibility_date: "2026-11-01",
    // The Agents SDK and pi reach Node's APIs through the Workers runtime's compatibility layer.
    compatibility_flags: ["nodejs_compat"],
  },
  cloudflare: { name: "motoko-web" },
});
