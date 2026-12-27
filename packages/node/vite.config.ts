import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vite.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    pack: {
      entry: { index: "src/index.ts", http: "src/http.ts" },
      platform: "node",
      fixedExtension: false,
    },
  }),
);
