import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vite.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    plugins: [cloudflareTest({ wrangler: { configPath: "./test/wrangler.jsonc" } })],
    run: {
      tasks: {
        typecheck: { command: "tsc -p tsconfig.json && tsc -p examples/browser/tsconfig.json" },
      },
    },
    pack: {
      entry: ["src/index.ts"],
      platform: "neutral",
    },
    test: {
      // runtime.test.ts evicts with abortAllDurableObjects(), which reaches every object, including other files'.
      fileParallelism: false,
    },
  }),
);
