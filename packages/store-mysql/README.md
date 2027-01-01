# @chia1104/motoko-store-mysql

Motoko's store on MySQL 8.0.24 or later: storage and a single-writer lease, built on Drizzle. Many
agent instances share one fixed set of `motoko_*` tables in the database the app's pool
connects to; each instance gets its own pi-durable `Storage`, and opening a new one is a row, never DDL.
Its `/durable` entry is the `SessionStore` of `@chia1104/motoko-durable`'s runtime, in the same database.

```bash
pnpm add @chia1104/motoko-core@beta @chia1104/motoko-pi@beta @chia1104/motoko-store-mysql@beta mysql2
pnpm add -E @earendil-works/pi-durable@1.12.0 @earendil-works/pi-ai@1.12.0 \
  @earendil-works/chord@1.12.0 @earendil-works/pi-schema@1.12.0
```

Read the [store-mysql docs](https://motoko.chia1104.dev/docs/store-mysql) for usage, the pool it needs, the schema and migrations.
