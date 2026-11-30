import pg from "pg";

import { config } from "./config.ts";
import { once } from "./once.ts";

/** The process's one pool, shared by Motoko's store and the app's tables. */
export const pool = (): pg.Pool => once("pool", () => new pg.Pool({ connectionString: config.databaseUrl }));
