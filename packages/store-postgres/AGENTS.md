# @chia1104/motoko-store-postgres

A Postgres store on Drizzle, built on motoko-pi's shared-database store (`@chia1104/motoko-pi/store`). `/pglite` runs the
same store on PGlite, and `/schema` loads no driver. `/durable` is motoko-durable's `SessionStore` (`src/sessions.ts`)
in the same `agent_runtime` schema, and loads neither motoko-pi nor pi-durable: `scripts/check-package.mjs` and
`packages/node/test/workspace.test.ts` check it.

store-mysql mirrors this package file for file. A change to one store's behaviour needs the same change in the other,
in its own dialect.

- A write runs only while the migrations journal holds exactly this package's migrations (`journalCheck` in
  `src/migrations.ts`), checked inside the write with no round trip of its own.
- `test/round-trips.test.ts` pins how many round trips each operation outside a commit costs.

## Migrations

drizzle-kit writes `migrations/`. To change the schema:

1. Edit `src/schema.ts`.
2. Run `pnpm db:generate` in this package. It writes the next migration folder.
3. Add that folder's name to `SHIPPED_MIGRATIONS` in `src/shipped.ts`. `test/schema.test.ts` fails until the two
   agree, and until drizzle-kit reports no pending diff.

## Tests

Without `TEST_DATABASE_URL`, tests run on PGlite only, without the cross-connection lease cases. Both run pi-durable's
storage conformance suite unmodified, Motoko's host suite, and the shared-database store suite of
`@chia1104/motoko-pi/store/testing`; `test/sessions.test.ts` runs motoko-durable's store suite and core's runtime suite
on the session store. Against a real Postgres each test file creates and drops a database of its own.
After `vp run build`, `vp run check:package` checks the built package as an app sees it.
