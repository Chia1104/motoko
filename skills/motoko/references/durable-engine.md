# Stateless servers on a durable engine

`@chia1104/motoko-durable` runs the session contract on a `SessionStore` and holds no state between calls. The agent's
work goes one step at a time through `advance`, which a driver calls from the app's engine, such as Vercel Workflow,
Temporal, Inngest or a job queue. Motoko ships no adapter for any engine, and a driver is a few lines of the app's own
code. This runtime needs pi-ai, not pi-durable.

Packages: `@chia1104/motoko-core`, `@chia1104/motoko-durable`, `@earendil-works/pi-ai` at the exact version the docs
name, and the `/durable` entry of `@chia1104/motoko-store-postgres` or `@chia1104/motoko-store-mysql` for the
`SessionStore`. To answer a browser over HTTP, add `@chia1104/motoko-node` with its pi peers, for `motokoHandler`.

## Read, in this order

Each page is at `https://motoko.chia1104.dev<path>.md`.

1. `/docs/choosing-packages`, the "A durable engine" tab and "Which runtime".
2. `/docs/durable`: the entries and an in-process example.
3. `/docs/durable/the-runtime`: `createDurableRuntime`'s options and its reports.
4. `/docs/durable/advance-and-the-driver`: the step the engine calls, and what a driver promises.
5. `/docs/durable/how-a-session-runs`: runs and their time limit, deferred tools, delegates, asks and compaction.
6. `/docs/store-postgres/durable-sessions` or `/docs/store-mysql/durable-sessions`.
7. `/docs/durable/the-session-store`, for the store and its live channel.

The pages above embed their examples, which are these files of `Chia1104/motoko`:

- `packages/durable/examples/in-process.ts`
- `packages/durable/examples/queue-driver.ts`
- `packages/store-postgres/examples/durable-sessions.ts`
- `packages/store-mysql/examples/durable-sessions.ts`

## What this setup needs

- Without `start`, the runtime's option for the app's driver, the runtime steps each session itself with
  `memoryDriver`, in the same process, and keeps nothing across a restart. That suits tests and local development. A
  server passes `start`, a driver on its engine.
- A driver keeps the promises its page lists. The package's `/testing` entry has `registerDriverConformance` to check
  one.
- `motokoHandler` takes any runtime that implements the session contract, this one included.
- motoko-durable runs a round's tool calls one at a time, where motoko-pi runs a parallel round together.
