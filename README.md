# Motoko

[![Motoko is a portable, durable runtime for interactive AI agents.](apps/docs/public/og.png)](https://motoko.chia1104.dev)

Give each user or workspace a named agent that lives inside your app. Users can steer it as it
works, close the app, and come back to approve a tool call even after the server restarts.
The same agent definition runs in Electron, on Node.js, or in a Cloudflare Durable Object.

[Quickstart](https://motoko.chia1104.dev/docs/quickstart) ·
[Choosing packages](https://motoko.chia1104.dev/docs/choosing-packages) ·
[Common tasks](https://motoko.chia1104.dev/docs/common-tasks) ·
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

While the agent looks up the ticket, Fuchikoma adds "Mention the refund." Submit that message with
`whenBusy: "steer"` and the agent reads it as soon as the current tool round finishes.

If sending the reply requires approval, Motoko saves the pending call. With persistent storage,
Fuchikoma can come back after a server restart and still approve or decline it. Your app reopens the
conversation with `runtime.get(assistant, "fuchikoma").session(id)`.

See the [complete Node.js example](packages/node/examples/script.ts) for the agent definition,
SQLite setup, and how to wait for an answer.

## Features

- **One agent definition, multiple hosts.** SQLite in Electron or Node, Postgres or MySQL behind Node servers, or a
  Cloudflare Durable Object.
- **Restarts and crashes lose no committed work.** pi-durable commits every message, tool call and decision before a
  client sees it. `runtime.recover()` carries unfinished work on after a restart.
- **Approvals outlive the process.** A call that waits for a person is stored, so the decision can come after a restart.
- **Each caller gets their own instance.** Keys and ports come from the instance, never from a request, so a resumed run
  uses its own caller's credentials.
- **Users steer a run while it goes on.** A message can join the run or wait behind it, and a waiting one can be
  withdrawn.
- **Agents work together.** A delegate hands tasks to sub-agents. A deferred tool waits for work elsewhere. Neither holds
  a process while it waits.
- **The client resumes by cursor.** It works over a WebSocket to a Durable Object or HTTP and SSE to a Node server, with
  React hooks.
- **Several Node servers can share a database (experimental).** A server forwards each call to the one that holds the
  instance's lease.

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
pnpm add -E @earendil-works/pi-durable@1.12.0 @earendil-works/pi-ai@1.12.0 \
  @earendil-works/chord@1.12.0 @earendil-works/pi-schema@1.12.0
```

## License

[MIT](LICENSE)
