import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { loadMigrations, migrateDatabase, openDatabase, safeCause } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { decryptBytes, manifestMacMatches } from "./backup-crypto.js";
import { BackupError } from "./backup-error.js";
import { sweepStaleStaging } from "./create-backup.js";
import {
  CONFIG_FILE_NAME,
  DATABASE_FILE_NAME,
  ENCRYPTED_SUFFIX,
  MAX_FILE_BYTES,
  VAULT_DIRECTORY_NAME,
} from "./manifest.js";
import type { BackupManifest } from "./manifest.js";
import { readManifest } from "./read-manifest.js";
import {
  clearSessionTables,
  countRows,
  integrityCheckPasses,
  readSchema,
  schemaFingerprint,
} from "./snapshot.js";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const RESTORED_CONFIG_NAME = "config.restored.json";
const RESTORE_STAGING_PREFIX = ".restore-staging-";
const DATABASE_SIDE_FILES = ["", "-wal", "-shm"] as const;
const SQLITE_HEADER = "SQLite format 3\0";
const IN_USE_BUSY_TIMEOUT_MS = 100;

type Migrations = readonly { version: number; checksum: string }[];

export interface RestoreOptions {
  readonly backupDir: string;
  /** The data directory that will hold `anton.sqlite`. */
  readonly targetDir: string;
  /** Needed when the backup is encrypted; when set, an unencrypted backup is refused. */
  readonly encryptionKey?: Buffer | undefined;
  /** Refuse an unencrypted backup even without a key (a key-less restore of one is then an error). */
  readonly requireEncrypted?: boolean;
  /** Explicit opt-in to restore into a directory that already holds files. */
  readonly allowNonEmptyTarget?: boolean;
  /** Where to restore the vault copy, when the backup has one. Must be empty or absent. */
  readonly vaultTargetDir?: string | undefined;
  /** Injected for tests: the migration versions and checksums this code knows. */
  readonly knownMigrations?: Migrations;
  readonly now?: () => Date;
  /** Injected for tests, to fail a move after the old database was set aside. */
  readonly renameFile?: typeof renameSync;
}

export interface RestoreResult {
  readonly databasePath: string;
  readonly manifest: BackupManifest;
  readonly vaultRestored: boolean;
  readonly migrationsApplied: number;
  /** Where the previous database files were moved when `allowNonEmptyTarget` replaced them. */
  readonly previousDatabaseMovedTo: string | undefined;
  readonly configPath: string;
}

/**
 * Restores into a clean data directory and verifies the result before it becomes visible.
 * The manifest is unsigned for an unencrypted backup: it guards against accidental corruption,
 * not against someone who can write to the backup folder, so the restored database is also
 * checked on its own (schema against this code's migrations, sessions cleared). With a key, the
 * manifest MAC and the per-file AAD make tampering and swaps fail. Rolling back to an older but
 * valid backup is not detectable. Errors carry a closed code and nothing else.
 */
export function restoreBackup(options: RestoreOptions): RestoreResult {
  const known: Migrations = options.knownMigrations ?? loadMigrations();
  const manifest = readManifest(options.backupDir);
  assertEncryptionExpectations(manifest, options);
  assertSchemaCompatible(manifest, known);
  const stored = readVerifiedFiles(options.backupDir, manifest, options);

  const hasVault = [...stored.keys()].some((name) => name.startsWith(`${VAULT_DIRECTORY_NAME}/`));
  const vaultTarget =
    options.vaultTargetDir !== undefined && hasVault ? options.vaultTargetDir : undefined;
  if (vaultTarget !== undefined) {
    assertEmptyOrAbsent(vaultTarget, "vault_target_not_empty");
  }
  if (existsSync(options.targetDir)) {
    sweepStaleStaging(options.targetDir, RESTORE_STAGING_PREFIX, options.now?.() ?? new Date());
  }
  assertTargetAllowed(options.targetDir, options.allowNonEmptyTarget === true);

  mkdirSync(options.targetDir, { recursive: true, mode: DIRECTORY_MODE });
  const staging = mkdtempSync(join(options.targetDir, RESTORE_STAGING_PREFIX));
  let vaultStage: string | undefined;
  try {
    const migrationsApplied = verifyDatabase(staging, stored, manifest, known);
    if (vaultTarget !== undefined) {
      vaultStage = stageVault(vaultTarget, stored);
    }
    const configName = existsSync(join(options.targetDir, RESTORED_CONFIG_NAME))
      ? `config.restored-${(options.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, "")}.json`
      : RESTORED_CONFIG_NAME;
    writeFileSync(join(staging, configName), requireFile(stored, CONFIG_FILE_NAME), {
      mode: FILE_MODE,
    });
    const aside = swapIn(options, staging, configName, vaultStage, vaultTarget);
    vaultStage = undefined;
    return {
      databasePath: join(options.targetDir, DATABASE_FILE_NAME),
      manifest,
      vaultRestored: vaultTarget !== undefined,
      migrationsApplied,
      previousDatabaseMovedTo: aside,
      configPath: join(options.targetDir, configName),
    };
  } catch (error) {
    throw error instanceof BackupError
      ? error
      : new BackupError("restore_failed", { cause: safeCause(error) });
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (vaultStage !== undefined) {
      rmSync(vaultStage, { recursive: true, force: true });
    }
  }
}

// An unencrypted backup is refused whenever the caller holds a key or demands encryption, so an
// attacker cannot downgrade a backup by replacing it with a plain one.
function assertEncryptionExpectations(manifest: BackupManifest, options: RestoreOptions): void {
  if (!manifest.encrypted) {
    if (options.encryptionKey !== undefined || options.requireEncrypted === true) {
      throw new BackupError("encryption_required");
    }
    return;
  }
  if (options.encryptionKey === undefined) {
    throw new BackupError("key_missing");
  }
  const { manifestMac } = manifest;
  // Spreading keeps the schema key order, which is the order the MAC was computed over.
  const canonical = JSON.stringify({ ...manifest, manifestMac: null });
  if (manifestMac === null || !manifestMacMatches(options.encryptionKey, canonical, manifestMac)) {
    throw new BackupError("decrypt_failed");
  }
}

function assertSchemaCompatible(manifest: BackupManifest, known: Migrations): void {
  const newestKnown = known.at(-1)?.version ?? 0;
  if (manifest.schemaVersion > newestKnown) {
    throw new BackupError("schema_newer_than_code");
  }
  const checksums = new Map(known.map((migration) => [migration.version, migration.checksum]));
  const mismatched = manifest.migrations.some(
    (migration) => checksums.get(migration.version) !== migration.checksum,
  );
  if (mismatched) {
    throw new BackupError("schema_mismatch");
  }
}

// Returns the plain bytes of every file, keyed by the name without the encrypted suffix, after
// the stored bytes matched their recorded checksum. Nothing is read from a file the manifest
// does not list.
function readVerifiedFiles(
  backupDir: string,
  manifest: BackupManifest,
  options: RestoreOptions,
): Map<string, Buffer> {
  const plain = new Map<string, Buffer>();
  for (const file of manifest.files) {
    if (file.bytes > MAX_FILE_BYTES) {
      throw new BackupError("file_too_large");
    }
    if (manifest.encrypted && !file.path.endsWith(ENCRYPTED_SUFFIX)) {
      throw new BackupError("manifest_invalid");
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(backupDir, ...file.path.split("/")));
    } catch {
      throw new BackupError("checksum_mismatch");
    }
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) {
      throw new BackupError("checksum_mismatch");
    }
    const name = manifest.encrypted ? file.path.slice(0, -ENCRYPTED_SUFFIX.length) : file.path;
    plain.set(
      name,
      manifest.encrypted && options.encryptionKey !== undefined
        ? decryptBytes(options.encryptionKey, bytes, manifest.backupId, file.path)
        : bytes,
    );
  }
  requireFile(plain, DATABASE_FILE_NAME);
  requireFile(plain, CONFIG_FILE_NAME);
  return plain;
}

function requireFile(files: Map<string, Buffer>, name: string): Buffer {
  const bytes = files.get(name);
  if (bytes === undefined) {
    throw new BackupError("manifest_invalid");
  }
  return bytes;
}

function assertEmptyOrAbsent(
  path: string,
  code: "target_not_empty" | "vault_target_not_empty",
): void {
  if (existsSync(path) && (!statSync(path).isDirectory() || readdirSync(path).length > 0)) {
    throw new BackupError(code);
  }
}

function assertTargetAllowed(targetDir: string, allowNonEmpty: boolean): void {
  if (!allowNonEmpty) {
    assertEmptyOrAbsent(targetDir, "target_not_empty");
    return;
  }
  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    throw new BackupError("target_not_empty");
  }
  assertDatabaseNotInUse(join(targetDir, DATABASE_FILE_NAME));
}

// A running server keeps the database open. Taking the write lock fails while another connection
// holds it; the exclusive attempt also fails while other connections have the WAL open.
function assertDatabaseNotInUse(path: string): void {
  if (!isSqliteFile(path)) {
    return;
  }
  let db: SqliteDatabase | undefined;
  try {
    db = openDatabase({ path, busyTimeoutMs: IN_USE_BUSY_TIMEOUT_MS });
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
  } catch {
    throw new BackupError("database_in_use");
  } finally {
    db?.close();
  }
}

function isSqliteFile(path: string): boolean {
  try {
    return (
      readFileSync(path).subarray(0, SQLITE_HEADER.length).toString("latin1") === SQLITE_HEADER
    );
  } catch {
    return false;
  }
}

// Runs on a staged copy only. The backup file is never trusted: its schema must be exactly what
// this code's migrations produce (no extra trigger, view or table), checked before anything
// writes to it, and its session tables are emptied whatever the manifest says.
function verifyDatabase(
  staging: string,
  stored: Map<string, Buffer>,
  manifest: BackupManifest,
  known: Migrations,
): number {
  const path = join(staging, DATABASE_FILE_NAME);
  writeFileSync(path, requireFile(stored, DATABASE_FILE_NAME), { mode: FILE_MODE });
  const db = openDatabase({ path });
  try {
    if (!integrityCheckPasses(db)) {
      throw new BackupError("integrity_check_failed");
    }
    const schema = readSchema(db);
    const sameMigrations =
      schema.schemaVersion === manifest.schemaVersion &&
      JSON.stringify(schema.migrations) === JSON.stringify(manifest.migrations);
    if (!sameMigrations || schemaFingerprint(db) !== referenceFingerprint(manifest, known)) {
      throw new BackupError("schema_mismatch");
    }
    clearSessionTables(db);
    const counts = countRows(db, Object.keys(manifest.rowCounts));
    for (const [table, expected] of Object.entries(manifest.rowCounts)) {
      if (counts[table] !== expected) {
        throw new BackupError("row_count_mismatch");
      }
    }
    try {
      return migrateDatabase(db, { backupDir: join(staging, "migration-backups") }).applied.length;
    } catch (error) {
      throw new BackupError("restore_migration_failed", { cause: safeCause(error) });
    }
  } finally {
    db.close();
  }
}

// The schema this code's migrations build up to the backup's version, in a throwaway database.
function referenceFingerprint(manifest: BackupManifest, known: Migrations): string {
  const reference = openDatabase({ path: ":memory:" });
  try {
    const sqlByVersion = new Map(loadMigrations().map((m) => [m.version, m.sql]));
    for (const migration of known) {
      const sql = sqlByVersion.get(migration.version);
      if (migration.version <= manifest.schemaVersion && sql !== undefined) {
        reference.exec(sql);
      }
    }
    return schemaFingerprint(reference);
  } finally {
    reference.close();
  }
}

// Written into a temp sibling of the target and renamed later, so a case-colliding name or a
// full disk fails here, before the live database is touched.
function stageVault(vaultTarget: string, stored: Map<string, Buffer>): string {
  const parent = dirname(vaultTarget);
  const stage = join(parent, `.${basename(vaultTarget)}.restore-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(parent, { recursive: true });
    mkdirSync(stage, { mode: DIRECTORY_MODE });
    const prefix = `${VAULT_DIRECTORY_NAME}/`;
    for (const [name, bytes] of stored) {
      if (!name.startsWith(prefix)) {
        continue;
      }
      const target = join(stage, ...name.slice(prefix.length).split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { flag: "wx", mode: FILE_MODE });
    }
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw new BackupError("vault_restore_failed", { cause: safeCause(error) });
  }
  return stage;
}

// Moves the old database aside, puts the new files in place and then the vault. Any failure undoes
// every step, so the target ends as it began. Returns where the old database went.
function swapIn(
  options: RestoreOptions,
  staging: string,
  configName: string,
  vaultStage: string | undefined,
  vaultTarget: string | undefined,
): string | undefined {
  const move = options.renameFile ?? renameSync;
  const targetDir = options.targetDir;
  const old = DATABASE_SIDE_FILES.map((suffix) => `${DATABASE_FILE_NAME}${suffix}`).filter((name) =>
    existsSync(join(targetDir, name)),
  );
  const stamp = (options.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, "");
  const asideDir = old.length === 0 ? undefined : join(targetDir, `pre-restore-${stamp}`);
  const movedAside: string[] = [];
  const placed: string[] = [];
  try {
    if (asideDir !== undefined) {
      mkdirSync(asideDir, { mode: DIRECTORY_MODE });
      for (const name of old) {
        move(join(targetDir, name), join(asideDir, name));
        movedAside.push(name);
      }
    }
    for (const name of [DATABASE_FILE_NAME, configName]) {
      move(join(staging, name), join(targetDir, name));
      placed.push(name);
    }
    if (vaultStage !== undefined && vaultTarget !== undefined) {
      move(vaultStage, vaultTarget);
    }
  } catch (error) {
    for (const name of placed) {
      rmSync(join(targetDir, name), { force: true });
    }
    for (const name of movedAside) {
      if (asideDir !== undefined) {
        renameSync(join(asideDir, name), join(targetDir, name));
      }
    }
    if (asideDir !== undefined) {
      rmSync(asideDir, { recursive: true, force: true });
    }
    throw error instanceof BackupError
      ? error
      : new BackupError("restore_failed", { cause: safeCause(error) });
  }
  return asideDir;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
