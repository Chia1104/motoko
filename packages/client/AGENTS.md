# @chia1104/motoko-client

The browser client, over two transports: `webSocketTransport` (a Durable Object's socket protocol) and `httpTransport`
(node's `motokoHandler`). `/react` adds the hooks.

- The same app code runs over either transport, so a change to one transport's behaviour usually needs the other.
- Only `src/react.ts` imports `react`.
- A socket change also runs cloudflare's tests, which hold the ones against a real Durable Object.

## Tests

`test/client.test.ts` uses a fake transport and `test/web-socket.test.ts` a fake socket. `test/http.test.ts` runs
against a real `motokoHandler` on Node's `http`.
