import { defineConfig } from "void/config";

export default defineConfig({
  target: "node",
  head: {
    title: "Motoko on Node",
    htmlAttrs: { lang: "en" },
    meta: [{ charset: "utf-8" }, { name: "viewport", content: "width=device-width, initial-scale=1" }],
  },
});
