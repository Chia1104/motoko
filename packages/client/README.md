# @chia1104/motoko-client

Motoko from the browser: one client over every transport. It follows sessions, folds each one's wire
events into a session view, resumes each from its last cursor when its connection drops, and makes the
calls an app needs, over a WebSocket to a Durable Object (`webSocketTransport`) or HTTP and
server-sent events to a server that mounts `motokoHandler` (`httpTransport`). `/react` adds hooks for a
session and the session list.

```bash
pnpm add @chia1104/motoko-client@beta
```

Read the [client docs](https://motoko.chia1104.dev/docs/client) for usage, the API and the transports.
