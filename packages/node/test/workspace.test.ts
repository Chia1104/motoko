import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

const packages = fileURLToPath(new URL("../../", import.meta.url));

async function sources(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

async function importsOf(pkg: string): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  for (const file of await sources(join(packages, pkg, "src"))) {
    const text = await readFile(file, "utf8");
    const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((match) => match[1]!);
    found.set(file, specifiers);
  }
  return found;
}

describe("package boundaries", () => {
  it("wire imports nothing but zod and its own modules", async () => {
    for (const [file, specifiers] of await importsOf("wire")) {
      for (const specifier of specifiers) {
        expect(specifier === "zod" || specifier.startsWith("./"), `${file} imports ${specifier}`).toBe(true);
      }
    }
  });

  it("the client imports nothing but wire, React for its hook, and its own modules", async () => {
    for (const [file, specifiers] of await importsOf("client")) {
      const allowed = (specifier: string) =>
        specifier === "@chia1104/motoko-wire" ||
        specifier === "@chia1104/motoko-wire/socket" ||
        specifier.startsWith("./") ||
        (specifier === "react" && file.endsWith("react.ts"));
      for (const specifier of specifiers) expect(allowed(specifier), `${file} imports ${specifier}`).toBe(true);
      const text = await readFile(file, "utf8");
      expect(/\b(process|Buffer|__dirname|require)\b[.(]/.test(text), `${file} uses a Node global`).toBe(false);
    }
  });

  it("core, pi and durable use no Node built-ins", async () => {
    for (const pkg of ["core", "pi", "durable"]) {
      for (const [file, specifiers] of await importsOf(pkg)) {
        for (const specifier of specifiers) {
          expect(specifier.startsWith("node:") || specifier.includes("/node"), `${file} imports ${specifier}`).toBe(
            false,
          );
        }
        const text = await readFile(file, "utf8");
        expect(/\b(process|Buffer|__dirname|require)\b[.(]/.test(text), `${file} uses a Node global`).toBe(false);
      }
    }
  });

  it("core is the contract alone: it imports wire, zod, pi-ai and its own modules, and pi-ai's values only in /testing", async () => {
    for (const [file, specifiers] of await importsOf("core")) {
      const allowed = (specifier: string) =>
        specifier === "@chia1104/motoko-wire" ||
        specifier === "zod" ||
        specifier.startsWith("./") ||
        specifier.startsWith("../") ||
        specifier === "@earendil-works/pi-ai" ||
        specifier.startsWith("@earendil-works/pi-ai/");
      for (const specifier of specifiers) expect(allowed(specifier), `${file} imports ${specifier}`).toBe(true);
      if (file.endsWith(join("src", "testing.ts")) || file.includes(join("src", "testing") + sep)) continue;
      const text = await readFile(file, "utf8");
      expect(/^import\s+(?!type\b)[^;]*from\s+"@earendil-works\//m.test(text), `${file} imports pi at runtime`).toBe(
        false,
      );
    }
  });

  it("pi's /tools loads core and zod alone, and pi only for its types, so a client may import a pi tool", async () => {
    const file = join(packages, "pi", "src", "tools.ts");
    const specifiers = (await importsOf("pi")).get(file);
    expect(specifiers, file).toBeDefined();
    for (const specifier of specifiers!) {
      const allowed =
        specifier === "zod" || specifier === "@chia1104/motoko-core" || specifier.startsWith("@earendil-works/");
      expect(allowed, `${file} imports ${specifier}`).toBe(true);
    }
    const text = await readFile(file, "utf8");
    expect(/^import\s+(?!type\b)[^;]*from\s+"@earendil-works\//m.test(text), `${file} imports pi at runtime`).toBe(
      false,
    );
  });

  it("durable runs on pi-ai alone: it imports wire, core, zod, pi-ai and its own modules, never pi-durable", async () => {
    for (const [file, specifiers] of await importsOf("durable")) {
      const allowed = (specifier: string) =>
        specifier === "@chia1104/motoko-wire" ||
        specifier === "@chia1104/motoko-core" ||
        specifier === "@chia1104/motoko-core/testing" ||
        specifier === "zod" ||
        specifier.startsWith("./") ||
        specifier.startsWith("../") ||
        specifier === "@earendil-works/pi-ai" ||
        specifier.startsWith("@earendil-works/pi-ai/");
      for (const specifier of specifiers) expect(allowed(specifier), `${file} imports ${specifier}`).toBe(true);
    }
  });

  it("the stores' /durable entries load neither motoko-pi nor pi-durable, so a server on motoko-durable needs neither", async () => {
    for (const pkg of ["store-postgres", "store-mysql"]) {
      const imports = await importsOf(pkg);
      const seen = new Set<string>();
      const external = new Set<string>();
      const visit = (file: string) => {
        if (seen.has(file)) return;
        seen.add(file);
        for (const specifier of imports.get(file) ?? []) {
          if (specifier.startsWith("./")) visit(join(file, "..", specifier));
          else external.add(specifier);
        }
      };
      visit(join(packages, pkg, "src", "durable.ts"));
      expect(seen.size, `${pkg}'s /durable modules`).toBeGreaterThan(1);
      for (const specifier of external) {
        expect(
          specifier.startsWith("@chia1104/motoko-pi") ||
            specifier.startsWith("@earendil-works/pi-durable") ||
            specifier.startsWith("@earendil-works/chord"),
          `${pkg}'s /durable entry imports ${specifier}`,
        ).toBe(false);
      }
    }
  });

  it("node's /http entry uses nothing of Node, so its handler runs on any Fetch runtime", async () => {
    const file = join(packages, "node", "src", "http.ts");
    for (const specifier of (await importsOf("node")).get(file)!) {
      expect(specifier.startsWith("node:") || specifier.startsWith("./"), `http.ts imports ${specifier}`).toBe(false);
    }
    const text = await readFile(file, "utf8");
    expect(/\b(process|Buffer|__dirname|require)\b[.(]/.test(text), "http.ts uses a Node global").toBe(false);
  });

  it("node loads node:sqlite only once a SQLite file opens, so an app of its listener or cluster alone never does", async () => {
    for (const [file] of await importsOf("node")) {
      const text = await readFile(file, "utf8");
      expect(
        /^import\s+(?!type\b)[^;]*from\s+"(?:node:sqlite|[^"]*\/sqlite\/node)"/m.test(text),
        `${file} imports SQLite statically`,
      ).toBe(false);
    }
  });

  it("core, pi and durable re-export nothing of pi: the app imports pi itself", async () => {
    const entries = {
      core: [".", "./testing"],
      pi: [".", "./testing", "./store", "./store/testing", "./sqlite", "./tools"],
      durable: [".", "./testing"],
    };
    for (const [pkg, exports] of Object.entries(entries)) {
      const manifest = JSON.parse(await readFile(join(packages, pkg, "package.json"), "utf8")) as {
        exports: Record<string, unknown>;
      };
      expect(Object.keys(manifest.exports), `${pkg} exports`).toEqual(exports);
      for (const [file] of await importsOf(pkg)) {
        const text = await readFile(file, "utf8");
        expect(/^export\s[^;]*from\s+"@earendil-works\//m.test(text), `${file} re-exports pi`).toBe(false);
      }
    }
  });

  it("every package using pi takes it as a peer at exactly the version the workspace tests", async () => {
    // pi changes its API even in a patch release, so a peer range would admit versions nothing here was tested on.
    const workspace = await readFile(join(packages, "..", "pnpm-workspace.yaml"), "utf8");
    const tested = /^ {4}"@earendil-works\/pi-ai": (\S+)$/m.exec(workspace)?.[1];
    expect(tested, "the pi catalog's version").toMatch(/^\d+\.\d+\.\d+$/);
    for (const pkg of ["core", "durable"]) {
      const manifest = JSON.parse(await readFile(join(packages, pkg, "package.json"), "utf8")) as {
        peerDependencies?: Record<string, string>;
      };
      expect(manifest.peerDependencies, `${pkg}'s peers`).toEqual({ "@earendil-works/pi-ai": tested });
    }
    for (const pkg of ["pi", "node", "cloudflare"]) {
      const manifest = JSON.parse(await readFile(join(packages, pkg, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      const pi = Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith("@earendil-works/"));
      expect(pi, `${pkg} depends on pi directly`).toEqual([]);
      for (const name of [
        "@earendil-works/chord",
        "@earendil-works/pi-ai",
        "@earendil-works/pi-durable",
        "@earendil-works/pi-schema",
      ]) {
        expect(manifest.peerDependencies?.[name], `${pkg} peer ${name}`).toBe(tested);
      }
    }
  });
});
