# @chia1104/motoko-pi

Motoko's runtime on pi-durable: `createPiRuntime`, which implements `@chia1104/motoko-core`'s session API, the host
contract and `processHost`, and the shared-database store that `@chia1104/motoko-store-postgres` and
`@chia1104/motoko-store-mysql` build on. It uses no Node built-ins, so it can run in a Node process, Electron or a
Durable Object.

pi is a peer dependency: install `@earendil-works/pi-durable`, `pi-ai`, `chord` and `pi-schema` at `1.11.0` beside the
runtime, and import models, providers and storages from them.

```bash
pnpm add @chia1104/motoko-core@beta @chia1104/motoko-pi@beta
pnpm add -E @earendil-works/pi-durable@1.11.0 @earendil-works/pi-ai@1.11.0 \
  @earendil-works/chord@1.11.0 @earendil-works/pi-schema@1.11.0
```

Read the [pi docs](https://motoko.chia1104.dev/docs/pi) for usage and every behaviour the runtime keeps.
