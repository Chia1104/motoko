# @chia1104/motoko-wire

The client contract of Motoko: one domain-free event vocabulary (`AgentWireEvent`), its zod
schemas, the `Cursor` a client resumes a stream from, `applyEvent`, the pure reducer that folds
events into a session view, and the call protocol every transport carries to an instance. It
imports nothing but zod: no pi, no provider SDK, no Node, so a browser bundle can use it.

```bash
pnpm add @chia1104/motoko-wire@beta
```

Read the [wire docs](https://motoko.chia1104.dev/docs/wire) for the events, the view and the protocols.
