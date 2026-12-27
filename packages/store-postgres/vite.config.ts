import { defineConfig, mergeConfig } from "vite-plus";

import shared from "../../vite.shared.ts";

export default mergeConfig(
  shared,
  defineConfig({
    run: {
      tasks: {
        // The task runner hands a task only the variables it names, and keys the cache on them. Without the URL the
        // real-database cases skip. With it, a cached offline run is never replayed as a database run.
        test: { command: "vp test", cache: { env: ["TEST_DATABASE_URL"] } },
      },
    },
    pack: {
      entry: {
        index: "src/index.ts",
        schema: "src/schema.ts",
        pglite: "src/pglite.ts",
        durable: "src/durable.ts",
        cli: "src/cli.ts",
      },
      platform: "node",
      sourcemap: true,
    },
    test: {
      hookTimeout: 60_000,
    },
  }),
);
