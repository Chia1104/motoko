# @chia1104/motoko-wire

The contract between a Motoko server and its clients: the wire events and their zod schemas, cursors, the
`applyEvent` reducer, the call protocol, and the socket protocol's frames (`/socket`).

- It imports only `zod`.
- `applyEvent` is pure: live events, replayed history and a resumed stream fold to the same view, so an event gives the
  same result whichever way it arrives.
- motoko-pi's transcriber (`pi/src/engine/transcriber.ts`), motoko-durable's log (`durable/src/log.ts`) and core's
  `historyEvents` (`core/src/history.ts`) produce the events, node and cloudflare serve them, and client
  consumes them. A change here updates those packages and their tests in the same change.
