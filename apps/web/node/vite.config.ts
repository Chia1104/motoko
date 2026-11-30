import { voidReact } from "@void/react/plugin";
import { defaultClientConditions, defaultServerConditions, defineConfig } from "vite-plus";
import type { Plugin } from "vite-plus";
import { voidPlugin } from "void";

/**
 * The workspace's packages resolve to their sources through their own export condition, as in the packages' tests.
 * It is added to every environment's conditions after the other plugins set theirs, since a package's exports, not
 * this list, decide the order they are tried in.
 */
function workspaceSources(): Plugin {
  return {
    name: "motoko-web:workspace-sources",
    enforce: "post",
    configEnvironment(name, config) {
      const defaults = name === "client" ? defaultClientConditions : defaultServerConditions;
      return { resolve: { conditions: [...(config.resolve?.conditions ?? defaults), "@chia1104/motoko-source"] } };
    },
  };
}

export default defineConfig({
  plugins: [voidPlugin(), voidReact(), workspaceSources()],
  run: {
    tasks: {
      // Not cached, as the packages' typecheck: the TypeScript 7 compiler reads the sources from a native process that
      // the task runner does not trace. `void prepare` writes the route types it reads first.
      typecheck: { command: "void prepare && tsc -p tsconfig.json && tsc -p tsconfig.pages.json", cache: false },
    },
  },
  // Sign in with ChatGPT returns to 127.0.0.1 only, so the dev server answers there.
  server: { host: "127.0.0.1" },
});
