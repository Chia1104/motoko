import { baseConfig } from "@chiastack/oxlint/base";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    printWidth: 120,
    sortPackageJson: false,
    ignorePatterns: [
      // drizzle-kit writes the migrations.
      "packages/store-postgres/migrations/**",
      "packages/store-mysql/migrations/**",
      // TanStack Router writes the docs site's route tree.
      "apps/docs/src/routeTree.gen.ts",
      // Changesets writes the changelogs.
      "packages/*/CHANGELOG.md",
    ],
    sortImports: {
      groups: [["builtin"], ["external"], ["workspace"], ["internal"], ["parent"], ["sibling"], ["index"], "unknown"],
      customGroups: [{ groupName: "workspace", elementNamePattern: ["@chia1104/motoko-*", "@chia1104/motoko-*/**"] }],
    },
    overrides: [
      {
        // The READMEs' and the docs' code blocks are laid out by hand for reading.
        files: ["**/*.md", "**/*.mdx"],
        options: { embeddedLanguageFormatting: "off" },
      },
    ],
  },
  lint: {
    extends: [baseConfig],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    ignorePatterns: ["**/*.d.ts", "apps/docs/src/routeTree.gen.ts"],
    options: { typeAware: true, typeCheck: true },
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      // The base preset turns the correctness category off; an unawaited commit or lease call must not slip through.
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
      // Dependencies mark what their next version drops; a use of it is a lint error, not a surprise at upgrade.
      "typescript/no-deprecated": "error",
      "oxc/no-accumulating-spread": "error",
      // A library reports through the app's `onReport`, never to the app's terminal.
      "no-console": "error",
    },
    overrides: [
      {
        files: ["**/*.{ts,tsx,mts,cts}"],
        rules: {
          // TypeScript intentionally allows a value and a type to share one name.
          "no-redeclare": "off",
        },
      },
      {
        // What pi-durable stores must be a `JsonObject`, and Drizzle's rows a `Record<string, unknown>`: only a type
        // alias has the implicit index signature these take.
        files: ["packages/pi/src/engine/**", "packages/store-postgres/src/**", "packages/store-mysql/src/**"],
        rules: { "typescript/consistent-type-definitions": "off" },
      },
      {
        files: ["packages/{wire,core,pi,durable,client}/src/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["node:*", "**/node"],
                  message: "This package also runs outside Node: reach Node through a host or the app.",
                },
              ],
            },
          ],
          // The type checker lets these through where pi-ai's types load Node's.
          "no-restricted-globals": ["error", "process", "Buffer", "global", "setImmediate", "__dirname", "__filename"],
        },
      },
      {
        // The command-line tool, and the examples, bench and scripts that print what they show.
        files: [
          "packages/store-postgres/src/cli.ts",
          "packages/store-mysql/src/cli.ts",
          "**/examples/**",
          "**/bench/**",
          "**/scripts/**",
        ],
        rules: { "no-console": "off" },
      },
    ],
  },
  staged: {
    "*": "vp fmt --no-error-on-unmatched-pattern",
  },
  run: {
    cache: true,
  },
});
