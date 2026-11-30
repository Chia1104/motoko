# @chia1104/motoko-store-mysql

A MySQL 8.0.24+ store on Drizzle, the twin of store-postgres with MySQL's statements. `/schema` loads no driver.

A change to one store's behaviour needs the same change in store-postgres, in its own dialect.

## MySQL's constraints

- MySQL has no `RETURNING`, so a transaction goes as one multi-statement query, and `createMysqlStore` takes only a
  pool created with `multipleStatements: true`. Bind every value as a parameter.
- A write runs only while the migrations journal holds exactly this package's migrations (`journalCheck` in
  `src/migrations.ts`), checked inside the write with no round trip of its own.
- A feature newer than MySQL 8.0.24 raises the minimum in the README's version table.

## Migrations

drizzle-kit writes `migrations/`. To change the schema:

1. Edit `src/schema.ts`.
2. Run `pnpm db:generate` in this package. It writes the next migration folder.
3. Add that folder's name to `SHIPPED_MIGRATIONS` in `src/shipped.ts`. `test/schema.test.ts` fails until the two
   agree, and until drizzle-kit reports no pending diff.

## Tests

Without `TEST_MYSQL_URL`, `vp run test` checks only the migration files and the CLI's usage.
`test/round-trips.test.ts` pins the statements the README's table states, so a changed statement updates both. After
`vp run build`, `vp run check:package` checks the built package as an app sees it.
