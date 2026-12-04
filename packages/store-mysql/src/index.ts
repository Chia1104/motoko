import type { Pool } from "mysql2/promise";

import { storeDatabase } from "./pool.ts";
import { createStore } from "./store.ts";
import type { MysqlStore, MysqlStoreOptions } from "./store.ts";

export { isTransientError } from "./database.ts";
export {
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
export { INDEXED_LENGTHS } from "./schema.ts";
export type { MysqlStorage } from "./storage.ts";
export type { MysqlLease, MysqlStore, MysqlStoreOptions } from "./store.ts";

/**
 * Creates the store over `pool`, which is mysql2's promise pool or a callback pool's `.promise()`. It is the runtime's
 * store on the runtime's tables, whose host is `processHost(store)`, and it serves `store.deleteScope` for any scope. The
 * store does not own the pool. The database must be migrated by `migrate()` or the CLI. Every lease, storage open and
 * delete checks that, and throws `SchemaVersionError` when it is not.
 *
 * The pool must be created with `multipleStatements: true`, or this throws a `TypeError`, because the store sends each
 * of its transactions as one multi-statement query. Give the store a pool of its own, as the store-mysql docs' "A pool
 * of its own" says.
 */
export function createMysqlStore(pool: Pool, options?: MysqlStoreOptions): MysqlStore {
  return createStore(storeDatabase(pool, "createMysqlStore"), options);
}
