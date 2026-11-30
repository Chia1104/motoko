# @chia1104/motoko-core

The Motoko runtime on pi-durable: agent definitions, the host contract, and `createAgentRuntime`, which runs
named agent instances. It uses no Node built-ins, so it can run in a Node process, Electron or a
Durable Object. `processHost(store)` is the host of a long-lived process on any store, such as
`@chia1104/motoko-node`'s SQLite files or `@chia1104/motoko-store-postgres`'s database.

pi is a peer dependency: install `@earendil-works/pi-durable`, `pi-ai`, `chord` and `pi-schema` at
`~1.6.0` beside the runtime, and import models, providers and storages from them.

```bash
pnpm add @chia1104/motoko-core \
  @earendil-works/pi-durable@~1.6.0 @earendil-works/pi-ai@~1.6.0 \
  @earendil-works/chord@~1.6.0 @earendil-works/pi-schema@~1.6.0
```

Read the [core docs](https://github.com/Chia1104/motoko/tree/main/apps/docs/content/docs/core) for usage and every behaviour the runtime keeps.
