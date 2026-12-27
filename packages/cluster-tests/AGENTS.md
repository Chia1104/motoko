# @chia1104/motoko-cluster-tests

Private and unpublished: two Motoko nodes in one process on one database, testing node's forwarding end to end. The node
docs' "Forwarding (experimental)" page is the spec.

- Cross-node tests go here: they need node, store-postgres and client together, and node cannot dev-depend on the
  store, which dev-depends on node.
- It runs on PGlite, and on a real Postgres too when `TEST_DATABASE_URL` is set.
- A crashed node is emulated in process (`test/nodes.ts`): its store's statements fail unsent and its server closes, so
  its leases are neither renewed nor released.
- `pnpm bench` (`bench/failover.ts`) measures the failover after a crash and the cost of a forward. The same docs page
  quotes its numbers.
