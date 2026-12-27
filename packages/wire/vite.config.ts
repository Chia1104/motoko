import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vite.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    pack: {
      entry: ["src/index.ts", "src/socket.ts"],
      platform: "neutral",
    },
  }),
);
