# @chia1104/motoko-store-mysql

Motoko's store on MySQL 8.0.24 or later: storage and a single-writer lease, built on Drizzle. Many
agent instances share one fixed set of `agent_runtime_*` tables in the database the app's pool
connects to; each instance gets its own pi-durable `Storage`, and opening a new one is a row, never DDL.

```bash
pnpm add @chia1104/motoko-core @chia1104/motoko-store-mysql mysql2
```

Read the [store-mysql docs](https://github.com/Chia1104/motoko/tree/main/apps/docs/content/docs/store-mysql) for usage, the pool it needs, the schema and migrations.
