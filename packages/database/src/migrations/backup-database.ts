import { closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseError, safeCause } from "../errors.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { formatVersion } from "./load-migrations.js";

export const BACKUPS_DIRECTORY_NAME = "backups";
/** What is left after a successful migration. */
export const BACKUPS_TO_KEEP = 5;
// A migration that always fails makes one backup per start. Without a cap a
// crash loop under a process supervisor would fill the disk, so the cap is
// enforced when a backup is created, not only after a success. It is far above
// BACKUPS_TO_KEEP so a few failed starts never push out the useful backups.
export const MAX_BACKUPS = 20;

// The pattern is the whole contract for retention: only files created by
// this module are ever deleted. The optional suffix numbers name collisions.
const BACKUP_FILE_PATTERN = /^anton-\d{8}T\d{9}Z-before-\d{4}(-\d+)?\.sqlite$/;
const BACKUP_DIRECTORY_MODE = 0o700;
// Backups hold the same personal data as the database.
const BACKUP_FILE_MODE = 0o600;
const MAX_NAME_ATTEMPTS = 100;

export type BackupRequest = {
  /** The first migration that is about to run. */
  beforeVersion: number;
  /** Where to put backups; defaults to `backups/` next to the database file. */
  backupDir: string | undefined;
  now: () => Date;
};

/**
 * Copies a file database before it is migrated. Returns the backup path, or
 * undefined for an in-memory database. VACUUM INTO reads a consistent
 * snapshot including the WAL, which a plain file copy of a live database
 * does not. Old backups are pruned later by `pruneBackups`, after the
 * migration succeeded; here only the hard cap is enforced.
 */
export function backupDatabase(db: SqliteDatabase, request: BackupRequest): string | undefined {
  const databasePath = db.location();
  if (databasePath === null) {
    return undefined;
  }
  const version = formatVersion(request.beforeVersion);
  try {
    const backupDir = request.backupDir ?? join(dirname(databasePath), BACKUPS_DIRECTORY_NAME);
    mkdirSync(backupDir, { recursive: true, mode: BACKUP_DIRECTORY_MODE });
    removeBackups(backupDir, listBackups(backupDir).slice(MAX_BACKUPS - 1));
    const backupPath = createPrivateFile(backupDir, backupFileBaseName(request.now(), version));
    try {
      // SQLite accepts an existing empty file, which keeps the 0600 mode.
      db.prepare("VACUUM INTO ?").run(backupPath);
    } catch (error) {
      rmSync(backupPath, { force: true });
      throw error;
    }
    return backupPath;
  } catch (error) {
    throw new DatabaseError("backup_failed", `Backup before migration ${version} failed`, {
      cause: safeCause(error),
    });
  }
}

/**
 * Keeps the newest BACKUPS_TO_KEEP backups by modification time and deletes
 * the rest, never the one named by `currentBackupPath`: a wrong clock must not
 * make a fresh backup look old.
 */
export function pruneBackups(currentBackupPath: string): void {
  const backupDir = dirname(currentBackupPath);
  const others = listBackups(backupDir).filter((name) => name !== basename(currentBackupPath));
  removeBackups(backupDir, others.slice(BACKUPS_TO_KEEP - 1));
}

function backupFileBaseName(at: Date, version: string): string {
  const compactUtc = at.toISOString().replace(/[-:.]/g, "");
  return `anton-${compactUtc}-before-${version}`;
}

// "wx" fails when the name is taken (same millisecond, frozen clock), so the
// next numbered name is tried. Creating the file here fixes its mode.
function createPrivateFile(backupDir: string, baseName: string): string {
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${String(attempt)}`;
    const path = join(backupDir, `${baseName}${suffix}.sqlite`);
    try {
      closeSync(openSync(path, "wx", BACKUP_FILE_MODE));
      return path;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }
  }
  throw new Error("No free backup file name");
}

/** Backup file names, newest first by modification time, ties broken by name. */
function listBackups(backupDir: string): string[] {
  return readdirSync(backupDir)
    .filter((name) => BACKUP_FILE_PATTERN.test(name))
    .map((name) => ({ name, modifiedAt: statSync(join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.modifiedAt - a.modifiedAt || b.name.localeCompare(a.name))
    .map(({ name }) => name);
}

function removeBackups(backupDir: string, names: readonly string[]): void {
  for (const name of names) {
    unlinkSync(join(backupDir, name));
  }
}
