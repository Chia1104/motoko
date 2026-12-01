import { drizzle } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";

import type { PoolDatabase } from "./database.ts";
import { checkSchemaOf, migrateOn } from "./migrations.ts";
import type { MigrateResult } from "./migrations.ts";

/**
 * The database of a store over `pool`, which must be created with `multipleStatements: true`, or this throws a
 * `TypeError` naming `store`, because a store sends each of its transactions as one multi-statement query.
 */
export function storeDatabase(pool: Pool, store: string): PoolDatabase {
  // mysql2 keeps the options it resolved on the core pool, which its typings do not show.
  const resolved = (pool as { pool?: { config?: { connectionConfig?: { multipleStatements?: unknown } } } }).pool;
  if (!resolved?.config?.connectionConfig?.multipleStatements) {
    throw new TypeError(
      `${store} needs a mysql2 pool created with multipleStatements: true, and one of its own: the store sends each transaction as one multi-statement query`,
    );
  }
  return drizzle({ client: pool });
}

/**
 * Creates or upgrades the runtime's tables with the migrations this package ships, on one connection of `pool`. A named
 * lock, `GET_LOCK`, on that connection serializes concurrent `migrate()` calls on the same database. MySQL commits each
 * DDL statement by itself, so a migration that fails part way leaves its earlier statements applied. Throws
 * `SchemaVersionError` for a database a newer release migrated, and changes nothing.
 */
export async function migrate(pool: Pool): Promise<MigrateResult> {
  const connection = await pool.getConnection();
  try {
    const result = await migrateOn(drizzle({ client: connection }));
    connection.release();
    return result;
  } catch (error) {
    // If its release failed, the connection may still hold the named lock, so it is destroyed, not returned to the
    // pool.
    connection.destroy();
    throw error;
  }
}

/**
 * Throws `SchemaVersionError` unless the database is migrated to exactly this package's migrations. It costs one round
 * trip.
 */
export function checkSchema(pool: Pool): Promise<void> {
  return checkSchemaOf(drizzle({ client: pool }));
}
