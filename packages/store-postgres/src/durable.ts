import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { SessionStore } from "@chia1104/motoko-durable";

import { createSessionStore } from "./sessions.ts";

export { isTransientError } from "./database.ts";
export {
  MIGRATIONS_SCHEMA,
  MIGRATIONS_TABLE,
  type MigrateResult,
  type SchemaState,
  SchemaVersionError,
  supportedMigrations,
} from "./migrations.ts";
export { checkSchema, migrate } from "./pool.ts";

/**
 * Creates the `SessionStore` of `@chia1104/motoko-durable`'s runtime over `pool`, in the runtime's tables. The store
 * does not own the pool. The database must be migrated by `migrate()` or the CLI. Every write checks that, and throws
 * `SchemaVersionError` when it is not. This entry loads neither motoko-pi nor pi-durable.
 */
export function createPostgresSessionStore(pool: Pool): SessionStore {
  return createSessionStore(drizzle({ client: pool }));
}
