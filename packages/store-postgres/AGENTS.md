# @chia1104/motoko-store-postgres

A Postgres store on Drizzle, built on motoko-pi's shared-database store (`@chia1104/motoko-pi/store`). `/pglite` runs the
same store on PGlite, and `/schema` loads no driver. `/durable` is motoko-durable's `SessionStore` (`src/sessions.ts`)
in the same `motoko` schema, and loads neither motoko-pi nor pi-durable: `scripts/check-package.mjs` and
`packages/node/test/workspace.test.ts` check it.

store-mysql mirrors this package file for file. A change to one store's behaviour needs the same change in the other,
in its own dialect.

- A write runs only while the migrations journal holds exactly this package's migrations (`journalCheck` in
  `src/migrations.ts`), checked inside the write with no round trip of its own.
- `test/round-trips.test.ts` pins how many round trips a lease, an open, a renewal and a document load cost.

## Migrations

drizzle-kit writes `migrations/`. To change the schema:

1. Edit `src/schema.ts`.
2. Run `pnpm db:generate` in this package. It writes the next migration folder.
3. Add that folder's name to `SHIPPED_MIGRATIONS` in `src/shipped.ts`. `test/schema.test.ts` fails until the two
   agree, and until drizzle-kit reports no pending diff.

From the first stable release on, never edit a released migration. Until then the root AGENTS.md's Design section says
how the schema changes.

## Tests

Without `TEST_DATABASE_URL`, tests run on PGlite only, without the cross-connection lease cases. Both run pi-durable's
storage conformance suite unmodified, Motoko's host suite, and the shared-database store suite of
`@chia1104/motoko-pi/store/testing`. `test/runtime-conformance.test.ts` runs core's runtime, snapshot and recovery
suites on the pi runtime over the store, and `test/sessions.test.ts` motoko-durable's store suite and the same three of
core's on the session store. Against a real Postgres each test file creates and drops a database of its own, and each
case of core's suites one of its own too. On PGlite each case gets an instance of its own, started from a copy of one
the test file migrated once (`migratedPGlite` in `test/helpers.ts`). After `vp run build`, `vp run check:package` checks the built package as an
app sees it.
