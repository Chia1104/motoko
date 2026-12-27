import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vite.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    run: {
      tasks: {
        typecheck: {
          command: "tsc -p tsconfig.json && tsc -p tsconfig.src.json && tsc -p examples/tsconfig.json",
        },
      },
    },
    pack: {
      entry: ["src/index.ts", "src/react.ts"],
      platform: "neutral",
    },
  }),
);
