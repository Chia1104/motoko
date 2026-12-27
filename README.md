# Motoko

[![Motoko is a portable, durable runtime for interactive AI agents.](apps/docs/public/og.png)](https://motoko.chia1104.dev)

Give each user or workspace a named agent that lives inside your app. Users can steer it as it
works, close the app, and come back to approve a tool call even after the server restarts.
The same agent definition runs in Electron, on Node.js, or in a Cloudflare Durable Object.

[Quickstart](https://motoko.chia1104.dev/docs/quickstart) ·
[Choosing packages](https://motoko.chia1104.dev/docs/choosing-packages) ·
[Documentation](https://motoko.chia1104.dev)

> [!WARNING]
> Motoko is experimental and in beta. Until its first stable release, APIs, wire formats and storage
> schemas change without a deprecation period, so do not rely on it in production yet.

## How it works

Define an agent once with `defineAgent`. The agent's kind and a name like `"fuchikoma"` identify an
**instance**. Each conversation with that instance is a **session**. Sending a message to an idle
session starts a **run**.

```ts
const fuchikoma = runtime.get(assistant, "fuchikoma");
const { id } = await fuchikoma.createSession();
const session = fuchikoma.session(id);

await session.submit({
  text: "Reply to the latest support ticket.",
  requestId: crypto.randomUUID(),
});
```

While the agent looks up the ticket, Fuchikoma adds “Mention the refund.” Submit that message with
`whenBusy: "steer"` and the agent reads it as soon as the current tool round finishes.

If sending the reply requires approval, Motoko saves the pending call. With persistent storage,
Fuchikoma can come back after a server restart and still approve or decline it. Your app reopens the
conversation with `runtime.get(assistant, "fuchikoma").session(id)`.

See the [complete Node.js example](packages/node/examples/script.ts) for the agent definition,
SQLite setup, and how to wait for an answer.

## Features

- **One agent definition, multiple hosts.** Run locally on SQLite in Electron, on a Node server
  with Postgres or MySQL, or in a Cloudflare Durable Object with its own SQLite database.
- **Restarts and crashes lose no committed work.** pi-durable commits every message, tool call and
  decision before anything is shown. Opening an instance carries on what the last process left, and
  `runtime.recover()` reopens unfinished instances after a restart without waiting for a call.
- **Approvals that outlive the process.** A call waiting for approval is parked in committed state,
  so it can still be approved or declined after a restart. Each session can run with a subset of the
  agent's tools and its own approval rule.
- **Each caller gets their own instance.** A multi-user server resolves models and ports (the app's
  capabilities that tools call) from the instance's scope, so a run resumed after a restart finds its
  caller's credentials again and never anyone else's. Instances nobody uses close and release their
  leases.
- **Steer a run while it is going.** A message sent during a run either joins it once the current
  tool round has its results, or waits as a follow-up that starts the next run. A queued message can
  be withdrawn before the agent reads it.
- **Agents that work together.** A delegate runs one sub-agent, or several at once, in child sessions
  and makes the tool's result of their answers. A deferred tool starts work elsewhere, such as in
  another instance, and its result is the reply. Neither holds a process while it waits.
- **One client, resumable by cursor.** Each session's events come from committed state. The client
  folds them into a view and resumes from its cursor after a dropped connection or a server restart,
  over a WebSocket to a Durable Object or HTTP and SSE to a Node server. `/react` adds hooks for a
  session and the session list.
- **Several Node servers on one database (experimental).** An instance runs on whichever node holds
  its lease. A node refused the lease forwards the call there in one hop, with no message queue.

## Choosing a runtime

Both runtimes implement the same [session API](apps/docs/content/docs/core/the-session-contract.mdx)
defined by `@chia1104/motoko-core`. Choose based on where your app keeps state and schedules work.

- **`@chia1104/motoko-pi`** runs on pi-durable. Use it when a process or Durable Object owns the
  instance's state. The host supplies storage, a single-writer lease, and wake-ups.
- **`@chia1104/motoko-durable`** uses your existing durable engine, such as Temporal or Vercel
  Workflow. Your app supplies a driver that calls `advance` to run one step at a time.

## Packages

| Package                                                      | What                                                                                                | Runs in                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| [`@chia1104/motoko-core`](packages/core)                     | Agent and tool definitions, the session contract every runtime implements, and `runCall`            | anywhere without Node built-ins           |
| [`@chia1104/motoko-pi`](packages/pi)                         | The runtime on pi-durable: `createPiRuntime`, the host contract and `processHost`                   | anywhere without Node built-ins           |
| [`@chia1104/motoko-durable`](packages/durable)               | The runtime on the app's durable engine: `createDurableRuntime`, `advance` and `SessionStore`       | anywhere without Node built-ins           |
| [`@chia1104/motoko-node`](packages/node)                     | SQLite per scope and Node's `http`; `/http` serves calls and SSE as a Fetch handler                 | Node ≥ 22.19; `/http` anywhere with Fetch |
| [`@chia1104/motoko-store-postgres`](packages/store-postgres) | A Postgres store (storage and lease) on Drizzle, with migrations, and a durable `SessionStore`      | Node ≥ 22.19                              |
| [`@chia1104/motoko-store-mysql`](packages/store-mysql)       | A MySQL 8.0.24+ store (storage and lease) on Drizzle, with migrations, and a durable `SessionStore` | Node ≥ 22.19                              |
| [`@chia1104/motoko-cloudflare`](packages/cloudflare)         | An Agents SDK capability on a Durable Object's SQLite and alarm                                     | a Cloudflare Durable Object               |
| [`@chia1104/motoko-client`](packages/client)                 | The browser client over a WebSocket or HTTP and SSE, with React hooks                               | a browser                                 |
| [`@chia1104/motoko-wire`](packages/wire)                     | Wire events, cursors, the `applyEvent` reducer and the call and socket protocols                    | anywhere (only zod)                       |

## Install

For Node.js 22.19 or later with SQLite, install Motoko alongside its pi peer dependencies.
Your app imports models, providers, and storage directly from pi. Every Motoko package is published under npm's
`beta` tag, all at one version.

```bash
pnpm add @chia1104/motoko-core@beta @chia1104/motoko-pi@beta @chia1104/motoko-node@beta
pnpm add -E @earendil-works/pi-durable@1.11.0 @earendil-works/pi-ai@1.11.0 \
  @earendil-works/chord@1.11.0 @earendil-works/pi-schema@1.11.0
```

## License

[MIT](LICENSE)
