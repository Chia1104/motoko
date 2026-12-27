#!/usr/bin/env node

import { DrizzleQueryError } from "drizzle-orm";
import mysql from "mysql2/promise";
import type { Pool } from "mysql2/promise";

import { checkSchema, migrate } from "./pool.ts";

const USAGE = "Usage: motoko-store-mysql [migrate|check]   (connection: MOTOKO_DATABASE_URL or DATABASE_URL)";

/** WHATWG parsing ends the user info at the last `@`, so a password with an unescaped `@` is hidden whole. */
const redact = (url: string): string => {
  try {
    const parsed = new URL(url);
    if (parsed.password !== "") parsed.password = "***";
    for (const key of [...parsed.searchParams.keys()]) if (/pass/i.test(key)) parsed.searchParams.set(key, "***");
    return parsed.href;
  } catch {
    return "the configured database";
  }
};

async function main(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const command = argv[0] ?? "migrate";
  if ((command !== "migrate" && command !== "check") || argv.length > 1) {
    console.error(USAGE);
    return 2;
  }
  const url = env.MOTOKO_DATABASE_URL || env.DATABASE_URL;
  if (url === undefined || url === "") {
    console.error(`No database: set MOTOKO_DATABASE_URL or DATABASE_URL.\n${USAGE}`);
    return 2;
  }
  let pool: Pool | undefined;
  try {
    // It throws at once for a URL that does not parse, with an error that holds the password beside its message.
    pool = mysql.createPool({ uri: url, connectionLimit: 1 });
    if (command === "check") {
      await checkSchema(pool);
      console.log(`Motoko tables at ${redact(url)} are up to date`);
    } else {
      const { applied } = await migrate(pool);
      console.log(
        applied.length === 0
          ? `Motoko tables at ${redact(url)} are up to date`
          : `Applied ${applied.length} migration(s) to ${redact(url)}: ${applied.join(", ")}`,
      );
    }
    return 0;
  } catch (error) {
    // Drizzle's own message is the statement's text. A refused `localhost` has no message, so the error prints whole.
    const failure = error instanceof DrizzleQueryError ? error.cause : error;
    console.error((failure instanceof Error && failure.message) || failure);
    return 1;
  } finally {
    await pool?.end();
  }
}

process.exitCode = await main(process.argv.slice(2), process.env);
