# @chia1104/motoko-cloudflare

`MotokoCapability` runs Motoko inside a Cloudflare Durable Object as an Agents SDK capability: the object's SQLite is
the store, its alarm the wake, and its WebSockets serve the socket protocol.

- Tests run in workerd on the objects in `test/worker.ts`, one file at a time, since `abortAllDurableObjects()` reaches
  every file's objects.
- `evictDurableObject()` waits for an object's work to drain, so it cannot evict mid-run. To cut a run off, reset the
  object; that closes the socket, and the client resumes from its cursor.

## Tests

`test/conformance.test.ts` runs motoko-pi's `registerSingleScopeHostConformance` and pi-durable's
`registerStorageConformance` on an object of `test/worker.ts`. `test/socket.test.ts` drives the socket protocol through
the client's `webSocketTransport`.
