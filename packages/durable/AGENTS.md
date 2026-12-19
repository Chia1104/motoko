# @chia1104/motoko-durable

The runtime on the app's own durable engine: `createDurableRuntime`, which implements core's session API on a
`SessionStore`, and `advance`, the step the app's driver calls. It uses pi-ai for the model and nothing of pi-durable.

`src/engine/` holds the moving parts. `doc.ts` and `calls.ts` are pure: the changes a step or one of the app's calls
makes to a session's document, which `test/doc.test.ts` tests without a store. `engine.ts` is what does the I/O: the
compare-and-set commit, the live channel, the app's options and the runtime's own waits (`TIMING`). `step.ts` takes a
session's next step with it, `tools.ts` the step of a tool round, and `readers.ts` serves `wait` and `events`.
`provider-sessions.ts` is the record of provider sessions that every runtime of the process shares, as pi-ai shares
their resources, and frees them with `cleanupSessionResources`.

## Invariants

- A session is one document and one append-only log (`src/log.ts`). What the model reads and what the stream sends
  both derive from the log. `nextStep` reads the next step from it, never from what an earlier call meant to do.
- Every write is a compare-and-set on the session's version (`SessionStore.commit`), so a step that runs twice, after a
  throw or on two workers, commits once. There is no lease and no lock.
- A call that gives a session work either starts a run in its own commit or sets `active` from false to true, and that
  flip starts the driver. A call retried after its commit landed starts the driver again, and so does a change that a
  sleeping step must see, such as an abort (`restart` in `src/engine/doc.ts`).
- The pages in `apps/docs/content/docs/durable` are the spec, and the queue driver in `examples/` passes the driver
  conformance suite.

## Tests

`test/session-conformance.test.ts` runs core's `registerRuntimeConformance`, `test/recovery-conformance.test.ts` its
`registerRecoveryConformance`, with a driver that keeps the sessions it drives across a crash, and
`test/snapshot-conformance.test.ts` its `registerSnapshotConformance` from this runtime into itself; motoko-pi's tests
hold the pairs of the two runtimes. `test/driver-conformance.test.ts` runs this package's `registerDriverConformance`
(`/testing`) on `memoryDriver` and the example queue driver, and `test/store-conformance.test.ts` runs
`registerSessionStoreConformance` on `memorySessionStore`. store-postgres and store-mysql run the store suite and core's
suite on their session stores, so after changing either suite or the runtime, run their tests too, with both databases.
After changing the runtime, run core's suites against motoko-pi too, since a case added for one runtime holds both.
