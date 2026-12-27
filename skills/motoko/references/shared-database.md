# Node servers on Postgres or MySQL

Many instances share one database, and any number of server processes serve them. Each process runs the pi runtime on
`processHost` of a shared-database store. A single-writer lease in the database decides which process an instance
runs in, its home.

Packages: `@chia1104/motoko-core`, `@chia1104/motoko-pi`, `@chia1104/motoko-node` for `motokoHandler`, and either
`@chia1104/motoko-store-postgres` with `pg` or `@chia1104/motoko-store-mysql` with `mysql2`, plus pi at the exact version
the docs name.

## Read, in this order

Each page is at `https://motoko.chia1104.dev<path>.md`.

1. `/docs/choosing-packages`, the "Node servers on Postgres or MySQL" tab.
2. `/docs/store-postgres` or `/docs/store-mysql`: the store, its options, the lease and a whole server.
3. `/docs/store-postgres/migrations` or `/docs/store-mysql/migrations`.
4. On MySQL, `/docs/store-mysql/a-pool-of-its-own` and `/docs/store-mysql/schema`.
5. `/docs/pi/the-runtime` and `/docs/pi/models-and-ports-per-caller`, since such a server is multi-user.
6. `/docs/node/calls-and-session-events-over-http`, to answer the browser from the app's framework.
7. `/docs/node/forwarding-experimental`, when more than one process serves at once.

The pages above embed their examples, which are these files of `Chia1104/motoko`:

- `packages/store-postgres/examples/server.ts`
- `packages/store-mysql/examples/server.ts`

## What this setup needs

- The store never runs DDL. Run its migrations before the runtime opens anything, as the store's page shows.
- The app ends the pool it passes the store, after `runtime.close()`. The Postgres store takes the pool the app already has.
- The MySQL store takes only a pool made with `multipleStatements: true`. Give it a pool nothing else uses, since that
  flag widens what an SQL injection in other code could do.
- Call `runtime.recover()` as the process starts, and again every lease TTL, so a crashed process's work carries on once
  its lease expires.
- `instance.open()` rejects with `LeaseHeldError` while another process holds the instance. Route the request to that
  process, or let forwarding do it, which is experimental.
- `motokoHandler` of `@chia1104/motoko-node/http` uses no Node API, so it mounts in Hono, a Next.js route handler, or any
  framework that speaks `Request` and `Response`. CORS preflight is the app's to answer, since the handler answers
  `OPTIONS` with 405.
- Do not run two pi versions on one database at once, which a rolling deploy across a pi upgrade would do.
