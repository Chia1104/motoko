# @chia1104/motoko-store-postgres

Motoko's store on Postgres: storage and a single-writer lease, built on Drizzle. Many agent instances
share one fixed set of tables in the `agent_runtime` schema; each instance gets its own pi-durable
`Storage`, and opening a new one is a row, never DDL.

```bash
pnpm add @chia1104/motoko-core @chia1104/motoko-store-postgres pg
```

Read the [store-postgres docs](https://github.com/Chia1104/motoko/tree/main/apps/docs/content/docs/store-postgres) for usage and migrations.
