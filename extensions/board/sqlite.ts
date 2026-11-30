/**
 * Synchronous SQLite for Pi's Node runtime (`node:sqlite`) and Bun tests (`bun:sqlite`).
 * Node is loaded with createRequire so Pi's jiti loader can open it. Bun's module name
 * stays a runtime string so Node does not try to resolve it.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { SqliteReadSafetyError, withDarwinWalReader } from "./sqlite-darwin-wal.ts";

const require = createRequire(import.meta.url);

export interface SqlStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): { lastInsertRowid: number; changes: number };
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
}

const BUSY_TIMEOUT_MS = 5000;

interface SyncDb {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { lastInsertRowid?: number | bigint; changes?: number };
  };
  close(throwOnError?: boolean): void;
}

export async function openSqlite(file: string, options: { readOnly?: boolean; setWal?: boolean } = {}): Promise<SqlDatabase> {
  const readOnly = options.readOnly ?? false;
  const db = typeof Bun !== "undefined" ? await openBun(file, readOnly) : openNode(file, readOnly);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  if (!readOnly && options.setWal !== false) db.exec("PRAGMA journal_mode = WAL");
  return wrap(db);
}

/** Admission transactions must finish before their caller can enter a native effect. */
export function openSqliteSync(file: string, options: { readOnly?: boolean; setWal?: boolean } = {}): SqlDatabase {
  const readOnly = options.readOnly ?? false;
  const db: SyncDb = typeof Bun !== "undefined"
    ? openBunDatabase(require("bun:" + "sqlite").Database, file, readOnly)
    : openNode(file, readOnly);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (!readOnly && options.setWal !== false) db.exec("PRAGMA journal_mode = WAL");
    return wrap(db);
  } catch (error) {
    closeDatabase(db);
    throw error;
  }
}

function openNode(file: string, readOnly: boolean): SyncDb {
  const mod = require("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options?: { enableForeignKeyConstraints?: boolean; timeout?: number; readOnly?: boolean },
    ) => SyncDb;
  };
  return new mod.DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: BUSY_TIMEOUT_MS, readOnly });
}

async function openBun(file: string, readOnly: boolean): Promise<SyncDb> {
  const specifier = "bun:" + "sqlite";
  const mod = (await import(specifier)) as { Database: BunDatabase };
  return openBunDatabase(mod.Database, file, readOnly);
}

type BunDatabase = new (path: string, options?: { create?: boolean; readonly?: boolean; readwrite?: boolean }) => SyncDb;

// Apple's SQLite needs a writable connection to initialize missing WAL sidecars.
// Configure that connection not to checkpoint, then finish on the read-only handle.
function openBunDatabase(Database: BunDatabase, file: string, readOnly: boolean): SyncDb {
  const db = new Database(file, { create: !readOnly, readonly: readOnly });
  if (!readOnly) return db;
  try {
    db.prepare("PRAGMA schema_version").get();
    return db;
  } catch (error) {
    if (process.platform === "darwin") {
      try {
        if ((error as { code?: unknown }).code !== "SQLITE_CANTOPEN" || !existsSync(file)) throw error;
        const sourceId = () => (db.prepare("SELECT sqlite_source_id() AS id").get() as { id?: unknown } | undefined)?.id;
        withDarwinWalReader(file, sourceId, BUSY_TIMEOUT_MS, () => {
          try { db.prepare("PRAGMA schema_version").get(); }
          catch (cause) {
            if ((cause as { code?: unknown }).code === "SQLITE_CANTOPEN") throw new SqliteReadSafetyError(cause);
            throw cause;
          }
        });
        return db;
      } catch (fallbackError) {
        closeDatabase(db);
        throw fallbackError;
      }
    }
    closeDatabase(db);
    if ((error as { code?: unknown }).code !== "SQLITE_CANTOPEN" || !existsSync(file)) throw error;
  }
  const fallback = new Database(file, { create: false, readwrite: true });
  fallback.exec("PRAGMA query_only = ON");
  return fallback;
}

function closeDatabase(db: SyncDb): void {
  // Bun's default close can leave prepared statements and WAL cleanup until garbage collection.
  if (typeof Bun !== "undefined") db.close(true);
  else db.close();
}

function wrap(db: SyncDb): SqlDatabase {
  return {
    exec(sql) {
      db.exec(sql);
    },
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        get(...params) {
          return asRow(statement.get(...params));
        },
        all(...params) {
          return asRows(statement.all(...params));
        },
        run(...params) {
          return insertResult(statement.run(...params));
        },
      };
    },
    close() {
      closeDatabase(db);
    },
  };
}

function asRow(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`SQLite row was ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

function asRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("SQLite all() did not return an array");
  return value.map((row) => {
    const parsed = asRow(row);
    if (!parsed) throw new Error("SQLite returned an empty row");
    return parsed;
  });
}

function insertResult(value: { lastInsertRowid?: number | bigint; changes?: number }): {
  lastInsertRowid: number;
  changes: number;
} {
  const id = value.lastInsertRowid;
  const lastInsertRowid = typeof id === "bigint" ? Number(id) : id;
  if (typeof lastInsertRowid !== "number" || !Number.isSafeInteger(lastInsertRowid)) {
    throw new Error("SQLite did not return an integer row id");
  }
  return { lastInsertRowid, changes: value.changes ?? 0 };
}
