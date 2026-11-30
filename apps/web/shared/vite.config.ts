import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      // Not cached, as the packages' typecheck: the TypeScript 7 compiler reads the sources from a native process that
      // the task runner does not trace.
      typecheck: { command: "tsc -p tsconfig.json", cache: false },
    },
  },
});
