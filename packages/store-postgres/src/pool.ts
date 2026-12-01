import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { asConnectionDatabase } from "./database.ts";
import { checkSchemaOf, migrateOn } from "./migrations.ts";
import type { MigrateResult } from "./migrations.ts";

/**
 * Creates or upgrades the runtime's tables with the migrations this package ships, in one transaction, on one
 * connection of `pool`. A session advisory lock on that connection serializes concurrent `migrate()` calls. Throws
 * `SchemaVersionError` for a database a newer release migrated, and changes nothing.
 */
export async function migrate(pool: Pool): Promise<MigrateResult> {
  const client = await pool.connect();
  // A dead connection emits `error` on its client. Without a listener, Node exits.
  const ignore = () => undefined;
  client.on("error", ignore);
  try {
    const result = await migrateOn(asConnectionDatabase(drizzle({ client })));
    client.off("error", ignore);
    client.release();
    return result;
  } catch (error) {
    // If its unlock failed, the connection may still hold the advisory lock, so it is destroyed, not returned to the
    // pool.
    client.release(true);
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
