import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

export const scopeKeyOf = (kind: SQLWrapper | string, name: SQLWrapper | string): SQL =>
  sql`unhex(sha2(concat(${kind}, x'00', ${name}), 256))`;

/** A column too short for its value would reject it in a strict `sql_mode`, and truncate it in a lax one. */
export function assertFits(value: string, length: number, what: string): void {
  if (value.length > length && [...value].length > length) {
    throw new Error(`${what} is too long for MySQL's index: at most ${length} characters of its JSON encoding`);
  }
}
