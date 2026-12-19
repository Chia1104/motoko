import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

// The repository's `skills/` teach an agent to build on Motoko by pointing it at these pages and the packages' examples,
// so a page, heading or example that moves without the skill breaks it. Their eval cases, in `skills/evals/`, name the
// same versions.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const docs = join(root, "apps", "docs", "content", "docs");

async function skillFiles(): Promise<{ file: string; text: string }[]> {
  const entries = await readdir(join(root, "skills"), { withFileTypes: true, recursive: true });
  const files = entries.filter((entry) => entry.isFile() && /\.(md|yaml)$/.test(entry.name));

  return Promise.all(
    files.map(async (entry) => {
      const file = join(entry.parentPath, entry.name);

      return { file, text: await readFile(file, "utf8") };
    }),
  );
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** The English page at a docs path: `/docs/core` is `core.mdx` or `core/index.mdx`. */
async function pageFile(path: string): Promise<string | undefined> {
  const page = path.replace(/^\/docs\/?/, "");
  const candidates = page === "" ? ["index.mdx"] : [`${page}.mdx`, join(page, "index.mdx")];

  for (const candidate of candidates) if (await exists(join(docs, candidate))) return join(docs, candidate);

  return undefined;
}

/** A heading's id as Fumadocs makes it, which is github-slugger's for the headings these pages hold. */
function headingId(heading: string): string {
  return heading
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Every docs page a skill names: a site URL, or a site path in code, with its anchor. */
function docsLinks(text: string): { path: string; anchor?: string }[] {
  const urls = [...text.matchAll(/https:\/\/motoko\.chia1104\.dev(\/docs(?:\/[\w-]+)*)(?:\.md)?(?:#([\w-]+))?/g)];
  const paths = [...text.matchAll(/`(\/docs(?:\/[\w-]+)*)(?:\.md)?(?:#([\w-]+))?`/g)];

  return [...urls, ...paths].map(([, path, anchor]) => ({ path: path!, anchor }));
}

describe("the skills", () => {
  it("link only docs pages and headings that exist", async () => {
    const files = await skillFiles();
    expect(files.length, "skill files").toBeGreaterThan(0);

    for (const { file, text } of files) {
      for (const { path, anchor } of docsLinks(text)) {
        const page = await pageFile(path);
        expect(page, `${file} links ${path}`).toBeDefined();
        if (anchor === undefined) continue;

        const headings = [...(await readFile(page!, "utf8")).matchAll(/^#{2,6} (.+)$/gm)];
        const ids = headings.map(([, heading]) => headingId(heading!));
        expect(ids, `${file} links ${path}#${anchor}`).toContain(anchor);
      }
    }
  });

  it("name only example files that exist", async () => {
    for (const { file, text } of await skillFiles()) {
      for (const [, path] of text.matchAll(/`(packages\/[^`\s]+)`/g)) {
        if (path!.includes("*")) continue;
        expect(await exists(join(root, path!)), `${file} names ${path}`).toBe(true);
      }
    }
  });

  it("name the pi version the workspace tests, and the Agents SDK range the Cloudflare package takes", async () => {
    const workspace = await readFile(join(root, "pnpm-workspace.yaml"), "utf8");
    const pi = /^ {4}"@earendil-works\/pi-ai": (\S+)$/m.exec(workspace)?.[1];
    const cloudflare = JSON.parse(await readFile(join(root, "packages", "cloudflare", "package.json"), "utf8")) as {
      peerDependencies: Record<string, string>;
    };
    const agents = cloudflare.peerDependencies.agents;

    for (const { file, text } of await skillFiles()) {
      for (const [, version] of text.matchAll(/`(\d+\.\d+\.\d+)`/g)) expect(version, `${file} names pi`).toBe(pi);
      for (const [, range] of text.matchAll(/`(>=\S+ <\S+)`/g)) expect(range, `${file} names agents`).toBe(agents);
      if (file.endsWith(join("references", "cloudflare.md"))) expect(text, file).toContain(`\`${agents}\``);
    }
  });
});
