# @chia1104/motoko-client

The browser client, over two transports: `webSocketTransport` (a Durable Object's socket protocol) and `httpTransport`
(node's `motokoHandler`). `/react` adds the hooks.

- The same app code runs over either transport, so a change to one transport's behaviour usually needs the other.
- Only `src/react.ts` imports `react`.
- A socket change also runs cloudflare's tests, which hold the ones against a real Durable Object.

## Tests

- `test/client.test.ts` tests the client against a fake transport: the fold, the status across a drop, the cursor it
  hands the transport, shared follows, parsed results and typed errors, the session list around the client's own
  creates and deletes, and `close`.
- `test/web-socket.test.ts` tests `webSocketTransport` against a fake socket, and `test/react.test.ts` renders each hook
  once with `react-dom/server`.
- `test/http.test.ts` runs `httpTransport` against a real `motokoHandler` on Node's `http`, offline on pi-ai's faux
  provider: a run's events in order, a stream cut mid-run resumed from the client's cursor with exactly the events a
  reader that stayed connected got, `resolve`'s headers, refusals ending the follow, the app's own routes through
  `paths`, and the SSE reader fed one byte at a time.
- Cloudflare's workerd tests run `webSocketTransport` against a real Durable Object.
