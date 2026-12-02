import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DatabaseError, safeCause } from "./errors.js";
import type { SqliteDatabase } from "./sqlite-database.js";

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

const IN_MEMORY_PATH = ":memory:";
// The database holds personal data: only the owner may enter a directory this
// package creates. Directories that already exist are never chmod-ed.
const DATABASE_DIRECTORY_MODE = 0o700;
// SQLite copies the mode of the main file onto the -wal and -shm files, so
// creating the main file privately first protects all three.
const DATABASE_FILE_MODE = 0o600;

export type OpenDatabaseOptions = {
  /** Absolute file path, or exactly ":memory:" for a throwaway database. */
  path: string;
  busyTimeoutMs?: number;
};

export function openDatabase(options: OpenDatabaseOptions): SqliteDatabase {
  const { path, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = options;
  const isInMemory = path === IN_MEMORY_PATH;
  if (!isInMemory) {
    assertPlainFilePath(path);
  }

  let db: SqliteDatabase;
  try {
    if (!isInMemory) {
      createPrivateFileIfMissing(path);
    }
    db = new DatabaseSync(path, {
      enableForeignKeyConstraints: true,
      timeout: busyTimeoutMs,
    });
  } catch (error) {
    throw openFailed(error);
  }

  try {
    configureConnection(db, { isInMemory, busyTimeoutMs });
  } catch (error) {
    db.close();
    throw error instanceof DatabaseError ? error : openFailed(error);
  }
  return db;
}

// node:sqlite opens with URI filenames enabled, so "file:..." and "?mode=" in a
// path would be read by SQLite as options. Only a plain absolute path is allowed.
function assertPlainFilePath(path: string): void {
  const isPlain =
    isAbsolute(path) && !path.startsWith("file:") && !/[?#\0]/.test(path) && !/[\\/]$/.test(path);
  if (!isPlain) {
    // The value is not echoed: it may be a secret pasted into the wrong variable.
    throw new DatabaseError(
      "invalid_database_path",
      'Database path must be an absolute file path or ":memory:"',
    );
  }
}

function createPrivateFileIfMissing(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: DATABASE_DIRECTORY_MODE });
  // Flag "a" creates a missing file and leaves an existing one untouched.
  closeSync(openSync(path, "a", DATABASE_FILE_MODE));
}

function openFailed(error: unknown): DatabaseError {
  return new DatabaseError("database_open_failed", "Could not open the database file", {
    cause: safeCause(error),
  });
}

function configureConnection(
  db: SqliteDatabase,
  settings: { isInMemory: boolean; busyTimeoutMs: number },
): void {
  // Blocks writes to sqlite_master and similar tricks even if SQL asks for them.
  // Older bindings lack the method; Node >=24.15 (our engine range) has it.
  if (typeof db.enableDefensive === "function") {
    db.enableDefensive(true);
  }
  if (!settings.isInMemory) {
    // WAL lets readers run while a write is in progress. NORMAL is the
    // recommended pairing: durable across app crashes, fast commits.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
  }
  // SQLite ignores a pragma it cannot honour, so check what actually took effect.
  assertPragma(db, "journal_mode", settings.isInMemory ? "memory" : "wal");
  assertPragma(db, "foreign_keys", 1);
  assertPragma(db, "busy_timeout", settings.busyTimeoutMs, "timeout");
}

function assertPragma(
  db: SqliteDatabase,
  pragma: string,
  expected: string | number,
  column: string = pragma,
): void {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  if (row?.[column] === expected) {
    return;
  }
  throw new DatabaseError("database_pragma_failed", `SQLite pragma ${pragma} did not take effect`);
}
