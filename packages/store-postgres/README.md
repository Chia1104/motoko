# @chia1104/motoko-store-postgres

Motoko's store on Postgres: storage and a single-writer lease, built on Drizzle. Many agent instances
share one fixed set of tables in the `agent_runtime` schema; each instance gets its own pi-durable
`Storage`, and opening a new one is a row, never DDL.

```bash
pnpm add @chia1104/motoko-core@beta @chia1104/motoko-store-postgres@beta pg
```

Read the [store-postgres docs](https://motoko.chia1104.dev/docs/store-postgres) for usage and migrations.
