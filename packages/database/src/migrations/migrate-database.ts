import { DatabaseError, MigrationError, safeCause, TransactionError } from "../errors.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";
import { backupDatabase, pruneBackups } from "./backup-database.js";
import { DEFAULT_MIGRATIONS_DIR, formatVersion, loadMigrations } from "./load-migrations.js";
import type { Migration } from "./load-migrations.js";

export type MigrateDatabaseOptions = {
  migrationsDir?: string;
  /** Defaults to `backups/` next to the database file. */
  backupDir?: string;
  now?: () => Date;
};

export type MigrationResult = {
  applied: readonly { version: number; name: string }[];
  /** Set when a backup was taken because migrations were pending. */
  backupPath?: string;
  /** Set when the migration succeeded but old backups could not be pruned. */
  retentionFailed?: true;
};

type AppliedMigration = { version: number; checksum: string };

/**
 * Brings the database up to the newest migration. Everything is validated
 * before the first write, a populated file database is backed up before it
 * changes, and each migration commits or rolls back as a unit. It never
 * deletes or recreates the database: any problem stops with an error.
 */
export function migrateDatabase(
  db: SqliteDatabase,
  options: MigrateDatabaseOptions = {},
): MigrationResult {
  const { migrationsDir = DEFAULT_MIGRATIONS_DIR, backupDir, now = () => new Date() } = options;
  if (db.isTransaction) {
    throw new TransactionError("transaction_misuse", "Migrations cannot run inside a transaction");
  }
  const migrations = loadMigrations(migrationsDir);
  const appliedBefore = readAppliedMigrations(db);
  const pending = planPending(migrations, appliedBefore);
  const [firstPending] = pending;
  if (firstPending === undefined) {
    return { applied: [] };
  }

  // A fresh database has nothing to lose, so only populated ones are backed up.
  const backupPath =
    appliedBefore.length > 0
      ? backupDatabase(db, { beforeVersion: firstPending.version, backupDir, now })
      : undefined;

  const applied: { version: number; name: string }[] = [];
  for (const migration of pending) {
    if (applyMigration(db, migration, now)) {
      applied.push({ version: migration.version, name: migration.name });
    }
  }
  if (backupPath === undefined) {
    return { applied };
  }
  return pruneAfterSuccess(backupPath, applied);
}

// Pruning comes last, so a failing migration never costs an old backup. A
// retention problem must not fail a migration that already succeeded, but it
// is reported (without the cause, which can hold a path) so the caller can log it.
function pruneAfterSuccess(
  backupPath: string,
  applied: MigrationResult["applied"],
): MigrationResult {
  try {
    pruneBackups(backupPath);
  } catch {
    return { applied, backupPath, retentionFailed: true };
  }
  return { applied, backupPath };
}

// A schema_migrations table of another shape, or a file that is not a
// database at all, surfaces here as raw SQLite errors.
function readAppliedMigrations(db: SqliteDatabase): AppliedMigration[] {
  try {
    createMigrationsTable(db);
    return readApplied(db);
  } catch (error) {
    if (error instanceof DatabaseError) {
      throw error;
    }
    throw new MigrationError("migration_failed", "Could not read schema_migrations", {
      cause: safeCause(error),
    });
  }
}

function createMigrationsTable(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
}

function readApplied(db: SqliteDatabase): AppliedMigration[] {
  const rows = db.prepare("SELECT version, checksum FROM schema_migrations ORDER BY version").all();
  return rows.map(({ version, checksum }) => {
    if (typeof version !== "number" || typeof checksum !== "string") {
      throw new DatabaseError("invalid_migration_files", "schema_migrations holds an invalid row");
    }
    return { version, checksum };
  });
}

function planPending(migrations: Migration[], applied: AppliedMigration[]): Migration[] {
  const byVersion = new Map(migrations.map((migration) => [migration.version, migration]));
  for (const row of applied) {
    const known = byVersion.get(row.version);
    if (known === undefined) {
      throw new MigrationError(
        "database_ahead",
        `Database has migration ${formatVersion(row.version)}, which this version of Anton does not know`,
      );
    }
    if (known.checksum !== row.checksum) {
      throw new MigrationError(
        "checksum_mismatch",
        `Applied migration ${describe(known)} was changed after it ran`,
      );
    }
  }

  const appliedVersions = new Set(applied.map((row) => row.version));
  const pending = migrations.filter((migration) => !appliedVersions.has(migration.version));
  const newestApplied = applied.at(-1)?.version ?? 0;
  const skipped = pending.find((migration) => migration.version < newestApplied);
  if (skipped !== undefined) {
    throw new MigrationError(
      "out_of_order",
      `Migration ${describe(skipped)} is not applied but a newer one is`,
    );
  }
  return pending;
}

// Returns false when another process applied the migration first.
function applyMigration(db: SqliteDatabase, migration: Migration, now: () => Date): boolean {
  try {
    return withTransaction<boolean>(db, () => {
      // Two processes may start together: look again now that we hold the write lock.
      if (isApplied(db, migration.version)) {
        return false;
      }
      db.exec(migration.sql);
      // A COMMIT or ROLLBACK inside the file would leave later statements
      // outside the transaction, so the migration could no longer be atomic.
      if (!db.isTransaction) {
        throw new DatabaseError("migration_failed", "Migration ended the transaction itself");
      }
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(migration.version, migration.name, migration.checksum, now().toISOString());
      return true;
    });
  } catch (error) {
    throw new MigrationError("migration_failed", `Migration ${describe(migration)} failed`, {
      cause: safeCause(error),
    });
  }
}

function isApplied(db: SqliteDatabase, version: number): boolean {
  return db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(version) !== undefined;
}

function describe(migration: Migration): string {
  return `${formatVersion(migration.version)}_${migration.name}`;
}
