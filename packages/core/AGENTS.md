# @chia1104/motoko-core

Motoko's contract: `defineAgent`, `defineTool` and the other definitions, the session API every runtime implements
(`src/session.ts`), `runCall`, which serves a wire call on that API, and the errors. It holds no runtime;
`@chia1104/motoko-pi` is the runtime on pi-durable.

## Invariants

- Core imports nothing of pi but pi-ai's types, with `import type`, so an app implements the session API on any durable
  engine without installing pi-durable. `packages/node/test/workspace.test.ts` checks it.
- motoko-pi's `PiRuntime` and `PiInstance` extend the session API, so a change to it typechecks only once
  motoko-pi follows it. Its pages in `apps/docs/content/docs/pi` change with it.
- A new `exports` entry also goes in `pack.entry` in `vite.config.ts` and in `packages/node/test/workspace.test.ts`.

## Tests

`/testing` holds the session contract's conformance suite, `registerRuntimeConformance`, the suite of work a crash cuts
off, `registerRecoveryConformance`, and the suite of an instance moved by a snapshot, `registerSnapshotConformance`,
which `packages/pi` and `packages/durable` run against their runtimes, and store-postgres and store-mysql against both
runtimes over their stores. `src/testing.ts` registers the cases, which `src/testing/` holds by topic beside the harness
they share. They are the only modules of core that load pi-ai at runtime, for the faux provider. After changing them or
the contract, run the tests of pi, durable, store-postgres and store-mysql too, the stores' with both databases.
