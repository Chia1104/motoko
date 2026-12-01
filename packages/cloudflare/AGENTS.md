# @chia1104/motoko-cloudflare

`MotokoCapability` runs Motoko inside a Cloudflare Durable Object as an Agents SDK capability: the object's SQLite is
the store, its alarm the wake, and its WebSockets serve the socket protocol.

- Tests run in workerd on the objects in `test/worker.ts`, one file at a time, since `abortAllDurableObjects()` reaches
  every file's objects.
- `evictDurableObject()` waits for an object's work to drain, so it cannot evict mid-run. To cut a run off, reset the
  object; that closes the socket, and the client resumes from its cursor.

## Tests

- The objects of `test/worker.ts` run motoko-pi's `registerSingleScopeHostConformance` against the capability's host,
  pi-durable's `registerStorageConformance` against the default store, an `Agent` that takes a submission over RPC and
  finishes the run on pi-ai's faux provider, runs and sleeps carried on by the alarm alone after
  `abortAllDurableObjects()`, the SDK's scheduler and state beside it, and an ask between two objects whose failed
  delivery the asked object's alarm tries again.
- `test/socket.test.ts` drives the socket protocol through the client's `webSocketTransport`, on an `Agent` and on a
  plain Durable Object with `WebSockets`: events in order, a reconnect that gets exactly what it missed, decisions on
  parked approvals, `sessionOptions` per connection, a deferred call resumed by a `reply`, a deleted session's follow
  ending, the app's own frames, and a follow carried on after `evictDurableObject()` with the socket hibernated.
