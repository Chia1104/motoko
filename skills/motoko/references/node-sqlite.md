# Electron, or one Node process

One process owns every instance, and keeps each in a SQLite file of its own. This fits an Electron app, a desktop or
CLI tool, and a Node server that runs as a single process. It needs Node 22.19 or later, for `node:sqlite`.

Packages: `@chia1104/motoko-core`, `@chia1104/motoko-pi`, `@chia1104/motoko-node`, and pi's `pi-durable`, `pi-ai`,
`chord` and `pi-schema` at the exact version the docs name.

## Read, in this order

Each page is at `https://motoko.chia1104.dev<path>.md`.

1. `/docs/quickstart`: a script that asks once, then a server with a SQLite file per user, then a browser page.
2. `/docs/node`: the two entries, and which of them loads SQLite.
3. `/docs/node/sqlite-storage`: `sqliteStore`'s options, the file per scope, and what recovers and erases.
4. `/docs/pi/the-runtime`: `createPiRuntime`'s options, an instance's lifecycle and the reports.
5. `/docs/node/calls-and-session-events-over-http`, when a browser or a renderer talks to the process.
6. `/docs/pi/recovering-after-a-restart` and `/docs/pi/closing-idle-instances`.

The pages above embed their examples, which are these files of `Chia1104/motoko`:

- `packages/node/examples/script.ts`
- `packages/node/examples/server.ts`
- `packages/node/examples/own-routes.ts`

## What this setup needs

- The host is `processHost(sqliteStore({ directory }))`. Each instance's file is `<directory>/<kind>/<name>.sqlite`,
  with the kind and the name encoded into safe file names, so a user ID can be the name as it is. The app can back up,
  copy or erase one user's instance by its file.
- `motokoHandler` mounts on Node's `http` through `nodeListener(handler)`. To serve it from the app's own framework,
  pass the Fetch handler to it instead.
- On shutdown, close the HTTP server and its open connections before `runtime.close()`. A follow never ends by itself,
  and its client reconnects from its cursor to the next process.
- In Electron, the runtime runs in the backend process, which is Node. The docs prescribe no transport for the
  renderer. The renderer can use `@chia1104/motoko-client`'s `httpTransport` against a `motokoHandler` the backend
  serves, or fold the session's events itself with `@chia1104/motoko-wire`'s `applyEvent` over the app's own IPC
  (`/docs/wire`).
- Moving users' instances from this setup to a server later is a documented path: `/docs/core/moving-an-instance`.
