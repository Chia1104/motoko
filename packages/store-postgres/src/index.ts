import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { createStore } from "./store.ts";
import type { PostgresStore, PostgresStoreOptions } from "./store.ts";

export { isTransientError } from "./database.ts";
export {
  MIGRATIONS_SCHEMA,
  MIGRATIONS_TABLE,
  type MigrateResult,
  type SchemaState,
  SchemaVersionError,
  supportedMigrations,
} from "./migrations.ts";
export {
  ConcurrentCommitError,
  LeaseHeldError,
  type LeaseLossReason,
  LeaseLostError,
  type LeaseOptions,
  ScopeDeletedError,
} from "@chia1104/motoko-pi/store";
export { checkSchema, migrate } from "./pool.ts";
export type { PostgresStorage } from "./storage.ts";
export type { PostgresLease, PostgresStore, PostgresStoreOptions } from "./store.ts";

/**
 * Creates the store over `pool`. It is the runtime's store on the runtime's tables, whose host is `processHost(store)`,
 * and it serves `store.deleteScope` for any scope. The store does not own the pool. The database must be migrated by
 * `migrate()` or the CLI. Every lease, storage open and delete checks that, and throws `SchemaVersionError` when it is
 * not.
 */
export function createPostgresStore(pool: Pool, options?: PostgresStoreOptions): PostgresStore {
  return createStore(drizzle({ client: pool }), options);
}
