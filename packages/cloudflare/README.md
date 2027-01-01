# @chia1104/motoko-cloudflare

Motoko in a Cloudflare Durable Object, as an Agents SDK capability. `MotokoCapability` runs one
instance, the one whose scope is the object, on a host made of the object's SQLite database (the store)
and its alarm (the wake-up), and serves Motoko's socket protocol on the object's WebSockets, which
`@chia1104/motoko-client`'s `webSocketTransport` speaks.

The Agents SDK and pi are peers: `agents` within one minor, `>=0.39.0 <0.40.0`, and the
`@earendil-works/*` packages at `1.12.0`.

```bash
pnpm add @chia1104/motoko-cloudflare@beta @chia1104/motoko-core@beta agents@~0.39.0
pnpm add -E @earendil-works/pi-durable@1.12.0 @earendil-works/pi-ai@1.12.0 \
  @earendil-works/chord@1.12.0 @earendil-works/pi-schema@1.12.0
# the browser's side
pnpm add @chia1104/motoko-client@beta
```

Read the [cloudflare docs](https://motoko.chia1104.dev/docs/cloudflare) for usage, the socket protocol, authorization and the wake.
