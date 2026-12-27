import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vite.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    pack: {
      entry: {
        index: "src/index.ts",
        testing: "src/testing.ts",
        "store/index": "src/store/index.ts",
        "store/testing": "src/store/testing.ts",
        sqlite: "src/sqlite.ts",
        tools: "src/tools.ts",
      },
      platform: "neutral",
    },
  }),
);
