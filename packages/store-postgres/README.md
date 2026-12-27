# @chia1104/motoko-store-postgres

Motoko's store on Postgres: storage and a single-writer lease, built on Drizzle. Many agent instances
share one fixed set of tables in the `motoko` schema; each instance gets its own pi-durable
`Storage`, and opening a new one is a row, never DDL. Its `/durable` entry is the `SessionStore` of
`@chia1104/motoko-durable`'s runtime, in the same database.

```bash
pnpm add @chia1104/motoko-core@beta @chia1104/motoko-pi@beta @chia1104/motoko-store-postgres@beta pg
pnpm add -E @earendil-works/pi-durable@1.11.0 @earendil-works/pi-ai@1.11.0 \
  @earendil-works/chord@1.11.0 @earendil-works/pi-schema@1.11.0
```

Read the [store-postgres docs](https://motoko.chia1104.dev/docs/store-postgres) for usage and migrations.
