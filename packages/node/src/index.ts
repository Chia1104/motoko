import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { validateSqliteSchemaPrefix } from "@earendil-works/chord/sqlite";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { Storage } from "@earendil-works/pi-durable";
import type { NodeSqliteStorageOptions } from "@earendil-works/pi-durable/storage/sqlite/node";

import { assertScope } from "@chia1104/motoko-core";
import type { StorageScope } from "@chia1104/motoko-core";
import { processLeases } from "@chia1104/motoko-pi";
import type { MotokoStore, Lease } from "@chia1104/motoko-pi";

import { eraseSqliteConversations, eraseThrough } from "./erase.ts";

export { eraseSqliteConversations } from "./erase.ts";
export { FORWARDED_BY, nodeCluster } from "./forward.ts";
export type { ClusterOptions } from "./forward.ts";
export { nodeListener } from "./listener.ts";
export type { FetchHandler, NodeListenerOptions } from "./listener.ts";

/** Opens one scope's pi-durable storage. `lease` is the lease held for this open. */
export type StorageFactory = (scope: StorageScope, lease: Lease) => Promise<Storage>;

/** Acquires one scope's single-writer lease. Rejects with `LeaseHeldError` while the lease is held. */
export type LeaseProvider = (scope: StorageScope) => Promise<Lease>;

export type SqliteStorageOptions = (
  | {
      /**
       * One SQLite file per scope, at `<directory>/<kind>/<name>.sqlite`. `scopeFileSegment` encodes each
       * segment, so any string is a safe, distinct file name.
       */
      readonly directory: string;
    }
  | {
      /** The file of a scope, for a layout of the host's own. Two scopes must never share a file. */
      readonly path: (scope: StorageScope) => string;
    }
) & {
  /** pi-durable's options of a Node SQLite storage, such as the connection's `busyTimeoutMs` and a table `prefix`. */
  readonly sqlite?: NodeSqliteStorageOptions;
};

const SAFE = /[a-z0-9_-]/;
const MAX_SEGMENT = 120;

/**
 * A scope's kind or name as one file name segment. Lowercase letters, digits, `_` and `-` are kept, and
 * every other UTF-8 byte is written `%XX`. Uppercase letters are encoded too, so the mapping stays
 * one-to-one on case-insensitive file systems such as those of macOS and Windows. A segment longer than
 * 120 characters keeps its first 80 and a SHA-256 digest of the whole value.
 */
export function scopeFileSegment(value: string): string {
  let encoded = "";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    encoded += byte < 0x80 && SAFE.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (encoded.length <= MAX_SEGMENT) return encoded;
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 32);
  return `${encoded.slice(0, 80)}~${digest}`;
}

const SQLITE = ".sqlite";
const DIGEST_SCOPE_SIDE_FILE = ".scope.json";

/** The file `sqliteStorage({ directory })` keeps a scope in. */
export function scopeFile(directory: string, scope: StorageScope): string {
  assertScope(scope);
  return join(directory, scopeFileSegment(scope.kind), `${scopeFileSegment(scope.name)}${SQLITE}`);
}

function segmentValue(segment: string): string | undefined {
  const bytes: number[] = [];
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (char === "%") {
      const hex = segment.slice(index + 1, index + 3);
      if (!/^[0-9A-F]{2}$/.test(hex)) return undefined;
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else if (SAFE.test(char)) {
      bytes.push(char.charCodeAt(0));
    } else {
      return undefined;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

function holdsDigest(file: string): boolean {
  return segmentValue(basename(dirname(file))) === undefined || segmentValue(basename(file, SQLITE)) === undefined;
}

async function scopeOfFile(directory: string, file: string): Promise<StorageScope | undefined> {
  const kind = segmentValue(basename(dirname(file)));
  const name = segmentValue(basename(file, SQLITE));
  let scope: StorageScope | undefined = kind !== undefined && name !== undefined ? { kind, name } : undefined;
  if (scope === undefined) {
    try {
      const noted = JSON.parse(
        await readFile(`${file.slice(0, -SQLITE.length)}${DIGEST_SCOPE_SIDE_FILE}`, "utf8"),
      ) as unknown;
      if (typeof noted === "object" && noted !== null && "kind" in noted && "name" in noted) {
        scope = { kind: noted.kind as string, name: noted.name as string };
      }
    } catch {
      return undefined;
    }
  }
  try {
    return scope !== undefined && scopeFile(directory, scope) === file ? scope : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every scope `sqliteStorage({ directory })` keeps a file for, each once. They are a superset of the scopes with
 * unfinished work, and `runtime.recover()` opens them all, since a SQLite file records no more. For a file whose name
 * holds a digest, the scope comes from the side file `sqliteStorage` writes beside it. Files of other layouts are
 * skipped.
 */
export async function* sqliteScopes(directory: string): AsyncGenerator<StorageScope, void, undefined> {
  let kinds;
  try {
    kinds = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const kind of kinds) {
    if (!kind.isDirectory()) continue;
    for (const entry of await readdir(join(directory, kind.name), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(SQLITE)) continue;
      const scope = await scopeOfFile(directory, join(directory, kind.name, entry.name));
      if (scope !== undefined) yield scope;
    }
  }
}

function fileOf(options: SqliteStorageOptions): (scope: StorageScope) => string {
  return "directory" in options ? (scope) => scopeFile(options.directory, scope) : options.path;
}

/**
 * pi-durable's SQLite storage on Node's built-in `node:sqlite`, one database file per scope. pi's
 * SQLite store runs in WAL mode, so commits survive a process crash. `secure_delete` is on, so what pi-durable deletes
 * is overwritten. SQLite's file locks do not make two writers safe. The lease does, within its reach.
 */
export function sqliteStorage(options: SqliteStorageOptions): StorageFactory {
  return openSqliteStorage(options, undefined);
}

/** `sqliteStorage`, which keeps each file's database in `held` while a storage holds it open, when it is given. */
function openSqliteStorage(
  options: SqliteStorageOptions,
  held: Map<string, SqliteDatabase> | undefined,
): StorageFactory {
  const fileFor = fileOf(options);
  return async (scope) => {
    const file = fileFor(scope);
    await mkdir(dirname(file), { recursive: true });
    if ("directory" in options && holdsDigest(file)) {
      await writeFile(`${file.slice(0, -SQLITE.length)}${DIGEST_SCOPE_SIDE_FILE}`, JSON.stringify(scope), {
        flag: "wx",
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const { prefix, ...connection } = options.sqlite ?? {};
    if (prefix !== undefined) validateSqliteSchemaPrefix(prefix);
    const [{ openNodeSqliteDatabase }, { SqliteStorage }] = await Promise.all([
      import("@earendil-works/pi-durable/storage/sqlite/node"),
      import("@earendil-works/pi-durable/storage/sqlite"),
    ]);
    const database = await openNodeSqliteDatabase(file, connection);
    try {
      await database.exec("PRAGMA secure_delete = ON");
    } catch (error) {
      await database.close().catch(() => undefined);
      throw error;
    }
    // `SqliteStorage.open` closes the database itself when it fails.
    return SqliteStorage.open(held === undefined ? database : heldWhileOpen(held, file, database), {
      ...(prefix !== undefined && { prefix }),
    });
  };
}

/** `database`, kept in `held` under `file` until it closes, so an erase reaches a file a storage holds through it. */
function heldWhileOpen(held: Map<string, SqliteDatabase>, file: string, database: SqliteDatabase): SqliteDatabase {
  const own: SqliteDatabase = {
    exec: (sql) => database.exec(sql),
    run: (sql, ...params) => database.run(sql, ...params),
    runCounted: (sql, ...params) => database.runCounted(sql, ...params),
    get: (sql, ...params) => database.get(sql, ...params),
    all: (sql, ...params) => database.all(sql, ...params),
    transaction: (callback) => database.transaction(callback),
    close: async () => {
      if (held.get(file) === own) held.delete(file);
      await database.close();
    },
  };
  held.set(file, own);
  return own;
}

/**
 * The complete store on SQLite files. Its storage is `sqliteStorage(options)` under `options.lease`, which defaults to
 * `processLeases`. It erases deleted sessions from a file its storage holds open through the storage's own connection,
 * which queues the erase behind the storage's transactions, and from a closed file with `eraseSqliteConversations`.
 * Either way it overwrites the deleted rows and truncates the write-ahead log. With `directory`, it gives
 * `runtime.recover()` every scope it keeps a file for, through `sqliteScopes`. `processHost(sqliteStore(options))`, with
 * `processHost` from `@chia1104/motoko-pi`, is its host.
 */
export function sqliteStore(options: SqliteStorageOptions & { readonly lease?: LeaseProvider }): MotokoStore {
  const fileFor = fileOf(options);
  const prefix = options.sqlite?.prefix;
  const held = new Map<string, SqliteDatabase>();
  return {
    lease: options.lease ?? processLeases,
    storage: openSqliteStorage(options, held),
    ...("directory" in options && { unfinished: () => sqliteScopes(options.directory) }),
    erase: (scope, _lease, conversations) => {
      const file = fileFor(scope);
      const open = held.get(file);
      const erasing = { ...(prefix !== undefined && { prefix }) };
      return open === undefined
        ? eraseSqliteConversations(file, conversations, erasing)
        : eraseThrough(open, file, conversations, erasing);
    },
  };
}
