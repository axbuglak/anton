import type { DatabaseSync } from "node:sqlite";

// The one place that names the SQLite binding. A later swap (for example to
// better-sqlite3) changes this alias and openDatabase, not the repositories.
export type SqliteDatabase = DatabaseSync;
