// Creates and upgrades the database: Motoko's tables from the store's shipped migrations, then the app's own.
// `pnpm db:migrate` runs it on the workspace's sources, where the store finds its SQL files.
import pg from "pg";

import { migrate } from "@chia1104/motoko-store-postgres";

import { config } from "../src/server/config.ts";
import { migrateApp } from "../src/server/schema.ts";

const pool = new pg.Pool({ connectionString: config.databaseUrl });
try {
  await migrate(pool);
  await migrateApp(pool);
  console.log("Migrated", new URL(config.databaseUrl).host);
} finally {
  await pool.end();
}
