# @chia1104/motoko-cloudflare

Motoko in a Cloudflare Durable Object, as an Agents SDK capability. `MotokoCapability` runs one
instance, the one whose scope is the object, on a host made of the object's SQLite database (the store)
and its alarm (the wake-up), and serves Motoko's socket protocol on the object's WebSockets, which
`@chia1104/motoko-client`'s `webSocketTransport` speaks.

The Agents SDK and pi are peers: `agents` within one minor, `>=0.34.0 <0.35.0`, and the
`@earendil-works/*` packages at `~1.6.0`.

```bash
pnpm add @chia1104/motoko-cloudflare @chia1104/motoko-core agents@~0.34.0 \
  @earendil-works/pi-durable@~1.6.0 @earendil-works/pi-ai@~1.6.0 \
  @earendil-works/chord@~1.6.0 @earendil-works/pi-schema@~1.6.0
# the browser's side
pnpm add @chia1104/motoko-client
```

Read the [cloudflare docs](https://github.com/Chia1104/motoko/tree/main/apps/docs/content/docs/cloudflare) for usage, the socket protocol, authorization and the wake.
