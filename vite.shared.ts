import { defineConfig } from "vite-plus";

// Workspace packages resolve to their sources through their own export condition, never to a stale
// build. (pi's packages export a `source` condition for files they do not ship, so the name is ours.)
// Setting conditions replaces Vite's defaults, so they are listed after it.
const SOURCE = "@chia1104/motoko-source";

export default defineConfig({
  run: { tasks: { typecheck: { command: "tsc -p tsconfig.json" } } },
  // Declarations from the sources alone: the tsconfig that also checks a package's vite.config.ts would pull in this file
  // and write its declaration beside it.
  pack: { dts: { tsconfig: "tsconfig.src.json" } },
  ssr: { resolve: { conditions: [SOURCE, "module", "node", "development|production"] } },
  test: {
    include: ["test/**/*.test.ts"],
    // A conformance case waits 10 s for an event before it says what it read instead.
    testTimeout: 30_000,
  },
});
