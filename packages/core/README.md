# @chia1104/motoko-core

Motoko's contract: agent and tool definitions, the session API every Motoko runtime implements, `runCall`, which
serves a wire call on that API, and the errors a call rejects with. It holds no runtime and never loads pi-durable, so
code that only defines agents or drives sessions depends on this package alone. It uses no Node built-ins.

`@chia1104/motoko-pi` is the runtime on pi-durable. pi-ai is a peer dependency, for its model types.

```bash
pnpm add @chia1104/motoko-core@beta
pnpm add -E @earendil-works/pi-ai@1.12.0
```

Read the [core docs](https://motoko.chia1104.dev/docs/core) for the definitions and the session contract.
