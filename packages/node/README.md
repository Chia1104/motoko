# @chia1104/motoko-node

Motoko in a long-lived process: an Electron backend or a Node server (Node 22.19 or later, for
`node:sqlite`). It keeps each instance in a SQLite file of its own, and answers a browser: calls
over HTTP, and each session's events as server-sent events.

| Entry                        | What                                                               | Runs on           |
| ---------------------------- | ------------------------------------------------------------------ | ----------------- |
| `@chia1104/motoko-node/http` | `motokoHandler`: calls and session events as a Fetch handler       | any Fetch runtime |
| `@chia1104/motoko-node`      | `sqliteStore`, `nodeListener` for Node's `http`, and `nodeCluster` | Node ≥ 22.19      |

```bash
pnpm add @chia1104/motoko-core @chia1104/motoko-node \
  @earendil-works/pi-durable@~1.6.0 @earendil-works/pi-ai@~1.6.0 \
  @earendil-works/chord@~1.6.0 @earendil-works/pi-schema@~1.6.0
```

Read the [node docs](https://github.com/Chia1104/motoko/tree/main/apps/docs/content/docs/node) for usage, the HTTP protocol, forwarding and the SQLite host.
