# @chia1104/motoko-pi

The runtime on pi-durable: `createPiRuntime`, which implements core's session API, and the host contract.
`src/engine/` holds the moving parts, and `src/store/` the shared-database store that store-postgres and store-mysql
build on. In the engine, `instance.ts` opens, arms and releases an instance, and `session.ts` holds the calls on one of
its sessions, which reach the instance only through `SessionHome`.

## Invariants

- Everything a client sees comes from committed state, through the transcriber. What only `pi.live` shows (a streaming
  reply, a retry wait) is superseded by the stored events that follow it.
- A wait parks in committed state and holds no process, so an idle close, a restart or an evicted Durable Object loses
  nothing. The one exception is the approval of a nested call that a tool other than code mode awaits, which holds its
  process until it is decided or `nestedApprovalTimeoutMs`, which has no default, passes.
- Whatever this package needs from Node, it reaches through a host.
- A new `exports` entry also goes in `pack.entry` in `vite.config.ts` and in `packages/node/test/workspace.test.ts`.

## Tests

`/testing` (the host conformance suite, and `crashablePi` for core's recovery suite) and `/store/testing` (the
shared-database store suite) run inside node, cloudflare, store-postgres and store-mysql, and store-postgres and
store-mysql run core's runtime, snapshot and recovery suites on this runtime over their stores. After changing either
entry or the runtime, run those packages' tests too.

`test/snapshot-conformance.test.ts` runs core's `registerSnapshotConformance` from this runtime into itself, into
motoko-durable and back, so motoko-durable is a dev dependency: after changing either runtime's export or import, run
these tests.
