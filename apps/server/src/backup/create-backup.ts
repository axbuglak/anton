import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { openDatabase, safeCause } from "@anton/database";
import { createVaultPolicy, parseRelativePath } from "@anton/integration-obsidian";
import type { VaultPolicy } from "@anton/integration-obsidian";
import type { SqliteDatabase } from "@anton/database";
import { encryptBytes, macManifest } from "./backup-crypto.js";
import { BackupError } from "./backup-error.js";
import type { ConfigExport } from "./export-config.js";
import {
  CONFIG_FILE_NAME,
  DATABASE_FILE_NAME,
  ENCRYPTED_SUFFIX,
  MANIFEST_FILE_NAME,
  MANIFEST_FORMAT,
  VAULT_DIRECTORY_NAME,
  manifestSchema,
} from "./manifest.js";
import type { BackupManifest } from "./manifest.js";
import {
  clearSessionTables,
  countRows,
  integrityCheckPasses,
  listCountableTables,
  readSchema,
} from "./snapshot.js";

export const STAGING_PREFIX = ".staging-";
const STALE_STAGING_MS = 60 * 60 * 1000;
export const BACKUP_DIRECTORY_PREFIX = "anton-backup-";
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const MAX_NAME_ATTEMPTS = 100;
const SAFE_SEGMENT = /^(?!\.{1,2}$)[^/\\\0\n\r]+$/;

export interface CreateBackupOptions {
  readonly databasePath: string;
  /** Directory that receives one `anton-backup-<UTC>` folder per backup. */
  readonly outputRoot: string;
  readonly antonVersion: string;
  readonly config: ConfigExport;
  readonly now?: () => Date;
  /** AES-256 key. Undefined means unencrypted. */
  readonly encryptionKey?: Buffer | undefined;
  /** Opt-in: absolute vault path. Undefined leaves the vault out. */
  readonly vaultPath?: string | undefined;
  readonly vaultExcludedFolders?: readonly string[];
}

export interface CreateBackupResult {
  readonly backupDir: string;
  readonly manifest: BackupManifest;
  readonly skippedVaultFiles: number;
}

type StoredFile = { path: string; sha256: string; bytes: number };

/**
 * Takes one backup. The database goes through VACUUM INTO, which reads a consistent snapshot of a
 * live WAL database while writers continue; a plain file copy would not. The folder is built under
 * a temporary name and renamed once the manifest is written, so a folder with a manifest is a
 * complete backup. Usable as a job handler: it takes plain options and returns a result.
 */
export function createBackup(options: CreateBackupOptions): CreateBackupResult {
  const now = options.now ?? (() => new Date());
  if (!existsSync(options.databasePath)) {
    throw new BackupError("backup_source_missing");
  }
  mkdirSync(options.outputRoot, { recursive: true, mode: DIRECTORY_MODE });
  sweepStaleStaging(options.outputRoot, STAGING_PREFIX, now());
  const staging = mkdtempSync(join(options.outputRoot, STAGING_PREFIX));
  try {
    chmodSync(staging, DIRECTORY_MODE);
    const built = buildInStaging(staging, options, now());
    const backupDir = publish(staging, options.outputRoot, now());
    return { ...built, backupDir };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error instanceof BackupError
      ? error
      : new BackupError("backup_failed", { cause: safeCause(error) });
  }
}

function buildInStaging(
  staging: string,
  options: CreateBackupOptions,
  createdAt: Date,
): { manifest: BackupManifest; skippedVaultFiles: number } {
  const files: StoredFile[] = [];
  const backupId = randomBytes(16).toString("hex");
  const store = (name: string, bytes: Buffer): void => {
    const stored = options.encryptionKey
      ? encryptBytes(options.encryptionKey, bytes, backupId, `${name}${ENCRYPTED_SUFFIX}`)
      : bytes;
    const path = options.encryptionKey ? `${name}${ENCRYPTED_SUFFIX}` : name;
    const target = join(staging, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: DIRECTORY_MODE });
    writeFileSync(target, stored, { mode: FILE_MODE, flag: "wx" });
    files.push({ path, sha256: sha256(stored), bytes: stored.length });
  };

  const snapshot = snapshotDatabase(options.databasePath, staging);
  store(DATABASE_FILE_NAME, snapshot.bytes);
  store(CONFIG_FILE_NAME, Buffer.from(`${JSON.stringify(options.config, null, 2)}\n`, "utf8"));

  let skippedVaultFiles = 0;
  if (options.vaultPath !== undefined) {
    skippedVaultFiles = copyVault(options.vaultPath, options.vaultExcludedFolders ?? [], store);
  }

  const unsigned: BackupManifest = manifestSchema.parse({
    format: MANIFEST_FORMAT,
    backupId,
    manifestMac: null,
    createdAt: createdAt.toISOString(),
    antonVersion: options.antonVersion,
    nodeVersion: process.version,
    schemaVersion: snapshot.schemaVersion,
    migrations: snapshot.migrations,
    encrypted: options.encryptionKey !== undefined,
    includesVault: options.vaultPath !== undefined,
    includesAuthSessions: false,
    files,
    rowCounts: snapshot.rowCounts,
  });
  // The MAC covers the manifest with manifestMac null: it ties file list, hashes and backup id
  // to the key. Without a key the manifest only guards against accidental corruption.
  const manifest: BackupManifest = options.encryptionKey
    ? { ...unsigned, manifestMac: macManifest(options.encryptionKey, JSON.stringify(unsigned)) }
    : unsigned;
  // Written last: its presence marks a complete backup.
  writeFileSync(join(staging, MANIFEST_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: FILE_MODE,
    flag: "wx",
  });
  return { manifest, skippedVaultFiles };
}

function snapshotDatabase(databasePath: string, staging: string) {
  const raw = join(staging, "snapshot.raw");
  const clean = join(staging, "snapshot.clean");
  try {
    return snapshotInto(databasePath, raw, clean);
  } finally {
    // Plaintext intermediates never outlive the call, even on failure.
    for (const leftover of [raw, `${raw}-wal`, `${raw}-shm`, clean]) {
      rmSync(leftover, { force: true });
    }
  }
}

function snapshotInto(databasePath: string, raw: string, clean: string) {
  const live = openDatabase({ path: databasePath });
  try {
    live.prepare("VACUUM INTO ?").run(raw);
  } finally {
    live.close();
  }
  chmodSync(raw, FILE_MODE);
  // Session hashes are deleted from the copy, then it is vacuumed again so freed pages do not
  // keep them in the file.
  const copy = openDatabase({ path: raw });
  let info: ReturnType<typeof inspectCopy>;
  try {
    clearSessionTables(copy);
    info = inspectCopy(copy);
    copy.prepare("VACUUM INTO ?").run(clean);
  } finally {
    copy.close();
  }
  chmodSync(clean, FILE_MODE);
  return { ...info, bytes: readFileSync(clean) };
}

function inspectCopy(copy: SqliteDatabase) {
  if (!integrityCheckPasses(copy)) {
    throw new BackupError("integrity_check_failed");
  }
  const schema = readSchema(copy);
  return { ...schema, rowCounts: countRows(copy, listCountableTables(copy)) };
}

// Same-directory rename keeps the publish atomic. A second backup in the same millisecond gets a
// numbered name rather than overwriting the first.
function publish(staging: string, outputRoot: string, at: Date): string {
  const base = `${BACKUP_DIRECTORY_PREFIX}${at.toISOString().replace(/[-:.]/g, "")}`;
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
    const target = join(outputRoot, attempt === 1 ? base : `${base}-${String(attempt)}`);
    if (!existsSync(target)) {
      renameSync(staging, target);
      return target;
    }
  }
  throw new BackupError("backup_output_exists");
}

function copyVault(
  vaultPath: string,
  excluded: readonly string[],
  store: (name: string, bytes: Buffer) => void,
): number {
  if (!existsSync(vaultPath) || !lstatSync(vaultPath).isDirectory()) {
    throw new BackupError("backup_source_missing");
  }
  // The real vault policy: same NFC and case folding and the same exclusion parsing as reads.
  const policy = createVaultPolicy(excluded);
  let skipped = 0;
  const walk = (relative: string): void => {
    const absolute = relative === "" ? vaultPath : join(vaultPath, ...relative.split("/"));
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const entryPath = posix.join(relative, entry.name);
      if (entry.isSymbolicLink()) {
        continue; // Never follow a link out of the vault.
      }
      if (entry.isDirectory()) {
        if (isReadable(policy, entryPath)) {
          walk(entryPath);
        }
      } else if (entry.isFile()) {
        if (
          entryPath.split("/").every((segment) => SAFE_SEGMENT.test(segment)) &&
          isReadable(policy, entryPath)
        ) {
          store(`${VAULT_DIRECTORY_NAME}/${entryPath}`, readFileSync(join(absolute, entry.name)));
        } else {
          skipped += 1;
        }
      }
    }
  };
  walk("");
  return skipped;
}

// A name the policy cannot parse (backslash, encoded traversal) is skipped, never backed up.
function isReadable(policy: VaultPolicy, entryPath: string): boolean {
  try {
    return policy.canRead(parseRelativePath(entryPath));
  } catch {
    return false;
  }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Removes leftovers of a crashed run: old directories with the prefix, never a link. */
export function sweepStaleStaging(root: string, prefix: string, now: Date): void {
  if (!existsSync(root)) {
    return;
  }
  for (const name of readdirSync(root)) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    const path = join(root, name);
    const info = lstatSync(path);
    if (info.isDirectory() && now.getTime() - statSync(path).mtimeMs > STALE_STAGING_MS) {
      rmSync(path, { recursive: true, force: true });
    }
  }
}
