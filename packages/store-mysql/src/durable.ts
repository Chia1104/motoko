import type { Pool } from "mysql2/promise";

import type { SessionStore } from "@chia1104/motoko-durable";

import { storeDatabase } from "./pool.ts";
import { createSessionStore } from "./sessions.ts";

export { isTransientError } from "./database.ts";
export {
  MIGRATIONS_TABLE,
  type MigrateResult,
  type SchemaState,
  SchemaVersionError,
  supportedMigrations,
} from "./migrations.ts";
export { checkSchema, migrate } from "./pool.ts";
export { INDEXED_LENGTHS } from "./schema.ts";

/**
 * Creates the `SessionStore` of `@chia1104/motoko-durable`'s runtime over `pool`, in the runtime's tables. The store
 * does not own the pool. The database must be migrated by `migrate()` or the CLI. Every write checks that, and throws
 * `SchemaVersionError` when it is not. This entry loads neither motoko-pi nor pi-durable.
 *
 * The pool must be created with `multipleStatements: true`, or this throws a `TypeError`, because the store sends each
 * of its writes as one multi-statement transaction.
 */
export function createMysqlSessionStore(pool: Pool): SessionStore {
  return createSessionStore(storeDatabase(pool, "createMysqlSessionStore"));
}
