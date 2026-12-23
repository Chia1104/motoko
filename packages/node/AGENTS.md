# @chia1104/motoko-node

Motoko in a long-lived Node or Electron process: `sqliteStore` (a SQLite file per scope), `nodeListener`,
`nodeCluster`, and in the `/http` entry `motokoHandler`, which serves calls over HTTP and session events over SSE.

- `src/http.ts` is the `/http` entry and runs on any Fetch runtime: it imports no `node:*` and none of this package's
  other modules. The root loads `node:sqlite` only once a SQLite file opens, so a Postgres server never loads it.
  `test/workspace.test.ts` checks both.
- Forwarding (`src/forward.ts`) is experimental. A node refused an instance's lease forwards the request in one hop to
  the lease's `holder`, the home node's internal URL, with the call protocol a browser uses. pi-durable commits before
  it shows, so forwarding needs no message queue. Its end-to-end tests are in `packages/cluster-tests`.
- `test/workspace.test.ts` and the `no-restricted-imports` rules in the root `vite.config.ts` guard the packages'
  boundaries. When a boundary changes on purpose, update the one that checks it.
