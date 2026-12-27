# Motoko

An AI-agent runtime on pi-durable, published as the `@chia1104/motoko-*` packages in `packages/`, with its docs site
in `apps/docs`. Before changing a package or the site, read its `AGENTS.md`. A package's pages in
`apps/docs/content/docs/<package>` are its spec, and tests cite them by title: a change in behaviour updates them in
the same change. A package's README is its npm page: what it is, how to install it, and a link to its docs.

`skills/motoko` is the skill an agent loads to build an app on Motoko (`npx skills add Chia1104/motoko`). It restates
no API: it holds the words, the choice of packages and the rules an app breaks most easily, and points into the docs'
Markdown and the packages' examples for everything else. A change that moves a page, a heading or an example it names,
or breaks one of its rules, updates it in the same change; `apps/docs/test/skill.test.ts` checks its links. Its eval
cases, in the layout `claude plugin eval` reads, are in `skills/evals/motoko`, outside the skill, so installing the
skill leaves them out.

## Commands

Run from the root with Vite+ (`vp`):

- `vp check`: format, lint, type-aware lint and type check. `vp check --fix` formats and applies safe fixes.
- `vp run -r typecheck`, `vp run -r test`, `vp run -r build`.
- `vp run ready`: the four above, in order.

Tests run offline on pi-ai's faux provider, against the workspace sources, so nothing needs building first. The
stores' real-database cases run only when `TEST_DATABASE_URL` and `TEST_MYSQL_URL` are set; set them before calling a
store change done:

```bash
docker run -d --rm --name motoko-pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
docker run -d --rm --name motoko-mysql -e MYSQL_ROOT_PASSWORD=pw -p 3306:3306 mysql:8.4
TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:5432/postgres TEST_MYSQL_URL=mysql://root:pw@127.0.0.1:3306 vp run -r test
```

## Releases

Changesets versions and publishes the packages, all at one version (`fixed` in `.changeset/config.json`). A change that
an app would notice adds a changeset in the same change, written for that app:
`pnpm changeset add --patch <package> --message "<what changed>"`. A change that breaks an app takes `--minor`, never
`--major`, and says what the app must do, such as making its databases again.

On main, `.github/workflows/release.yml` gathers the pending changesets into a version pull request, and merging it
publishes to npm through trusted publishing. While `.changeset/pre.json` holds prerelease mode, every version is a beta
on npm's `beta` dist-tag, which the docs' install commands name. `pnpm changeset pre exit` leads to the first stable
release. npm sets up a trusted publisher only for a package it already has, so a new package's first version is
published by hand.

## Design

- Motoko has only beta releases, so for now an API changes outright: remove the obsolete path, option or export in the
  same change, with no compatibility layer, fallback or alias. Stored data changes outright too: a store's one migration
  is generated anew, and a pi-durable document, task or signal keeps `version` 1 with no `migrate`. A pull request that
  changes what is stored says that development databases and exported snapshots must be made again. This rule ends at
  the first stable release. From then on a change keeps existing apps working wherever it can: a store's tables change
  through a new migration, and a document, task or signal whose stored shape changes takes the next `version` with a
  `migrate`.
- Build the simplest implementation that fully meets today's requirements, with no speculative abstraction,
  configuration or indirection. Simple is not a stopgap: make architectural decisions for the long term, and land no
  design meant to be replaced later.
- Grow a feature in layers: first the smallest version that works end to end, then each capability on top of it, with
  `vp run ready` passing at every step.
- Use what the packages already depend on, pi above all, before writing your own or adding a package, and read its
  documentation and types before concluding it lacks a capability. Add an established, maintained library only when
  it removes more complexity than it brings.

## Rules across packages

- pi (`@earendil-works/*`) is the app's own dependency: every package takes it as a `peerDependency` at exactly the
  version the `pi` catalog in `pnpm-workspace.yaml` pins, since pi changes its API even in a patch release, and core
  and pi re-export none of it. Moving to a new pi updates the version the docs name, in every install command, in
  `apps/docs/content/docs/choosing-packages.mdx`'s "The pi version" and in `skills/`, in the same change. Core takes only pi-ai, for its types, so the contract installs without pi-durable.
- `wire`, `core`, `pi` and `durable` run in a browser, Electron or a Durable Object, and `client` in a browser: their
  `src/` uses no `node:*` import and no Node global.
- A library reports through the app's `onReport`. `console` is for CLIs, examples, benches and scripts only.
- Two places enforce the import rules above: `packages/node/test/workspace.test.ts` (pi's exact peer version, no
  re-export of pi, and what `wire`, `core`, `client` and `durable` may import) and the `no-restricted-imports` rules in
  the root `vite.config.ts` (no `node:*` import in `wire`, `core`, `pi`, `durable` and `client`), whose
  `no-restricted-globals` rule keeps Node's globals out of the same five.
- Behaviour asserted by `packages/core/src/testing/*` or `registerStoreConformance` stays there rather than being
  duplicated in package-local tests; graduating a contract into a shared conformance suite removes its superseded local
  tests in the same change. Test shared helpers, option validation, retry state machines and `InstanceLifecycle`
  branches once at their owner, keeping only a thin wiring check at each store or transport.
- A docs page's usage example is a file in the package's `examples/`, which the package typechecks and the page
  embeds with `<include>` (a path relative to the page), so the page always shows the file as it is.
- Docs, code comments and commit messages are in English.

## Words

The code uses these words precisely:

- **instance**: one named agent of a kind, worked on by one writer at a time. Its **scope** is the kind and name that
  identify it and everything it stores.
- **session**: one conversation within an instance. A **run** is the agent's work from one user message until it
  answers, fails or is aborted.
- **store**: storage plus a single-writer lease. A **host** is a store plus wake-ups.
- **home**: wherever an instance's lease is held. Every call and reader of the instance is served there.
- **ports**: the app's capabilities that tools call, resolved for the caller who owns the instance.

Names take **motoko** for the product and whatever leaves the code: the runtime contract, host, store, client, handler,
errors, protocol, tables, environment variables and stored keys (`MotokoRuntime`, `MotokoHost`, `motokoClient`,
`motoko_scopes`, `MOTOKO_DATABASE_URL`). They take **agent** only for what an app defines with `defineAgent` and what
holds it (`AgentDefinition`, `agent.kind`). A runtime's own types take its engine's name (`PiRuntime`,
`DurableRuntime`).
