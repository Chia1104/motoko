import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vite.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    pack: {
      entry: {
        index: "src/index.ts",
        testing: "src/testing.ts",
      },
      platform: "neutral",
    },
  }),
);
