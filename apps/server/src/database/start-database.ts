import {
  migrateDatabase as defaultMigrateDatabase,
  openDatabase as defaultOpenDatabase,
  type MigrationResult,
  type SqliteDatabase,
} from "@anton/database";

export interface StartDatabaseOptions {
  readonly path: string;
  /** Injectable for tests. */
  readonly now?: () => Date;
  readonly openDatabase?: typeof defaultOpenDatabase;
  readonly migrateDatabase?: typeof defaultMigrateDatabase;
}

export interface StartedDatabase {
  readonly database: SqliteDatabase;
  readonly result: MigrationResult;
}

/**
 * Opens the database and brings it to the latest schema. If migrating fails the handle is
 * closed and the error rethrown as is: the file is never deleted or recreated, so the owner
 * can inspect it.
 */
export function startDatabase(options: StartDatabaseOptions): StartedDatabase {
  const {
    path,
    now,
    openDatabase = defaultOpenDatabase,
    migrateDatabase = defaultMigrateDatabase,
  } = options;

  const database = openDatabase({ path });
  try {
    const result = migrateDatabase(database, now === undefined ? {} : { now });
    return { database, result };
  } catch (error) {
    database.close();
    throw error;
  }
}
