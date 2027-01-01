# @chia1104/motoko-durable

Motoko's runtime for a server that already has a durable engine, such as Vercel Workflow, Temporal, Inngest or a job
queue. `createDurableRuntime` implements `@chia1104/motoko-core`'s session API on a `SessionStore`, and the agent's
work goes one step at a time through `runtime.advance(ref)`, which the app's own driver calls from its engine. It needs
pi-ai, not pi-durable, and uses no Node built-ins.

```bash
pnpm add @chia1104/motoko-core@beta @chia1104/motoko-durable@beta
pnpm add -E @earendil-works/pi-ai@1.12.0
```

Read the [durable runtime docs](https://motoko.chia1104.dev/docs/durable) for usage, the driver's promises and every
behaviour the runtime keeps.
