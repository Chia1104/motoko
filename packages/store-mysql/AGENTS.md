# @chia1104/motoko-store-mysql

A MySQL 8.0.24+ store on Drizzle, the twin of store-postgres with MySQL's statements. `/schema` loads no driver.
`/durable` is motoko-durable's `SessionStore` (`src/sessions.ts`) in the same database, and loads neither motoko-pi nor
pi-durable: `scripts/check-package.mjs` and `packages/node/test/workspace.test.ts` check it.

A change to one store's behaviour needs the same change in store-postgres, in its own dialect.

## MySQL's constraints

- MySQL has no `RETURNING`, so a transaction goes as one multi-statement query, and `createMysqlStore` takes only a
  pool created with `multipleStatements: true`. Bind every value as a parameter.
- A write runs only while the migrations journal holds exactly this package's migrations (`journalCheck` in
  `src/migrations.ts`), checked inside the write with no round trip of its own.
- A feature newer than MySQL 8.0.24 raises the minimum in the version table of the docs' "Schema" page.

## Migrations

drizzle-kit writes `migrations/`. To change the schema:

1. Edit `src/schema.ts`.
2. Run `pnpm db:generate` in this package. It writes the next migration folder.
3. Add that folder's name to `SHIPPED_MIGRATIONS` in `src/shipped.ts`. `test/schema.test.ts` fails until the two
   agree, and until drizzle-kit reports no pending diff.

From the first stable release on, never edit a released migration. Until then the root AGENTS.md's Design section says
how the schema changes.

## Tests

Without `TEST_MYSQL_URL`, `vp run test` runs only the cases that need no server. With one, the tests run
pi-durable's storage conformance suite unmodified, Motoko's host suite, and the shared-database store suite of
`@chia1104/motoko-pi/store/testing`, with its other-process case. `test/runtime-conformance.test.ts` runs core's
runtime, snapshot and recovery suites on the pi runtime over the store, and `test/sessions.test.ts` motoko-durable's
store suite and the same three of core's on the session store; each test file creates and drops a database of its own,
and each case of core's suites one of its own too. `test/round-trips.test.ts` pins the round trips the table on the
docs' index page states, so a changed statement updates both. After `vp run build`, `vp run check:package` checks the
built package as an app sees it.
