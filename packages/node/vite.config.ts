import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vitest.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    run: {
      tasks: {
        // This task is not cached. The TypeScript 7 compiler reads the sources from a native process that the
        // task runner does not trace, so a cached run would replay a pass after the sources changed.
        typecheck: { command: "tsc -p tsconfig.json", cache: false },
      },
    },
    pack: {
      entry: { index: "src/index.ts", http: "src/http.ts" },
      format: "esm",
      platform: "node",
      dts: { tsconfig: "tsconfig.src.json" },
      fixedExtension: false,
    },
  }),
);
