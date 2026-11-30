# @chia1104/motoko-wire

The client contract of Motoko: one domain-free event vocabulary (`AgentWireEvent`), its zod
schemas, the `Cursor` a client resumes a stream from, `applyEvent`, the pure reducer that folds
events into a session view, and the call protocol every transport carries to an instance. It
imports nothing but zod: no pi, no provider SDK, no Node, so a browser bundle can use it.

```bash
pnpm add @chia1104/motoko-wire
```

Read the [wire docs](https://github.com/Chia1104/motoko/tree/main/apps/docs/content/docs/wire) for the events, the view and the protocols.
