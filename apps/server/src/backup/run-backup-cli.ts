import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/load-config.js";
import { readPackageVersion } from "../read-package-version.js";
import { applyRetention } from "./apply-retention.js";
import { BACKUP_KEY_ENV, parseBackupKey } from "./backup-crypto.js";
import { BackupError, describeFailure } from "./backup-error.js";
import type { BackupErrorCode } from "./backup-error.js";
import { createBackup } from "./create-backup.js";
import { exportConfig } from "./export-config.js";
import { isValidRetentionPolicy } from "./retention.js";
import { restoreBackup } from "./restore-backup.js";

const DEFAULT_KEEP_DAILY = 7;
const DEFAULT_KEEP_WEEKLY = 4;
const DEFAULT_OUTPUT_DIRECTORY = "storage/backups";
type Env = Readonly<Record<string, string | undefined>>;

export const BACKUP_USAGE = `Usage:
  pnpm backup [--out <dir>] [--include-vault] [--encrypt] [--keep-daily N] [--keep-weekly M]
  pnpm restore --from <backup-dir> --to <data-dir> [--vault-to <dir>] [--allow-non-empty] [--require-encrypted]
Encryption key: ${BACKUP_KEY_ENV} (64 hex characters), never stored.`;

export interface CliResult {
  readonly exitCode: 0 | 1;
  readonly lines: readonly string[];
}

/** Both CLIs return lines and an exit code and never throw, so cron sees one closed code. */
export function runBackupCli(
  argv: readonly string[],
  env: Env,
  now: () => Date = () => new Date(),
): CliResult {
  return guarded(() => {
    const args = parse(argv, {
      out: { type: "string" },
      "include-vault": { type: "boolean" },
      encrypt: { type: "boolean" },
      "keep-daily": { type: "string" },
      "keep-weekly": { type: "string" },
    });
    const config = loadConfigOrFail(env);
    const policy = {
      keepDaily: toInt(args["keep-daily"], DEFAULT_KEEP_DAILY),
      keepWeekly: toInt(args["keep-weekly"], DEFAULT_KEEP_WEEKLY),
    };
    if (!isValidRetentionPolicy(policy)) {
      throw new BackupError("invalid_arguments");
    }
    const wantsVault = args["include-vault"] === true;
    if (wantsVault && config.obsidian.vaultPath === undefined) {
      throw new BackupError("invalid_arguments");
    }
    const outputRoot = resolve(args.out ?? DEFAULT_OUTPUT_DIRECTORY);
    const result = createBackup({
      databasePath: config.database.path,
      outputRoot,
      antonVersion: readPackageVersion(),
      config: exportConfig(env, config.policyFile),
      now,
      encryptionKey: args.encrypt === true ? parseBackupKey(env[BACKUP_KEY_ENV]) : undefined,
      vaultPath: wantsVault ? config.obsidian.vaultPath : undefined,
      vaultExcludedFolders: config.obsidian.excludedFolders,
    });
    const removed = applyRetention(outputRoot, policy);
    return [
      "backup ok",
      `schema version: ${String(result.manifest.schemaVersion)}`,
      `files: ${String(result.manifest.files.length)}`,
      `encrypted: ${String(result.manifest.encrypted)}`,
      `vault included: ${String(result.manifest.includesVault)}`,
      `old backups removed: ${String(removed.length)}`,
      `location: ${result.backupDir}`,
    ];
  });
}

export function runRestoreCli(argv: readonly string[], env: Env): CliResult {
  return guarded(() => {
    const args = parse(argv, {
      from: { type: "string" },
      to: { type: "string" },
      "vault-to": { type: "string" },
      "allow-non-empty": { type: "boolean" },
      "require-encrypted": { type: "boolean" },
    });
    if (args.from === undefined || args.to === undefined) {
      throw new BackupError("invalid_arguments");
    }
    const encryptionKey = env[BACKUP_KEY_ENV] ? parseBackupKey(env[BACKUP_KEY_ENV]) : undefined;
    const result = restoreBackup({
      backupDir: resolve(args.from),
      targetDir: resolve(args.to),
      encryptionKey,
      requireEncrypted: args["require-encrypted"] === true,
      allowNonEmptyTarget: args["allow-non-empty"] === true,
      vaultTargetDir: args["vault-to"] === undefined ? undefined : resolve(args["vault-to"]),
    });
    return [
      "restore ok",
      `schema version: ${String(result.manifest.schemaVersion)}`,
      `migrations applied after restore: ${String(result.migrationsApplied)}`,
      `vault restored: ${String(result.vaultRestored)}`,
      "Auth sessions are not restored: pair the browser again.",
      "Rebuild the search index: POST /api/v1/memory/reindex (or restart with the vault configured).",
      `database: ${result.databasePath}`,
    ];
  });
}

function guarded(run: () => string[]): CliResult {
  try {
    return { exitCode: 0, lines: run() };
  } catch (error) {
    return { exitCode: 1, lines: [describeFailure(error).line] };
  }
}

function parse<T extends Record<string, { type: "string" | "boolean" }>>(
  argv: readonly string[],
  options: T,
) {
  try {
    return parseArgs({ args: [...argv], options, strict: true, allowPositionals: false }).values;
  } catch {
    throw new BackupError("invalid_arguments");
  }
}

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  return /^\d{1,4}$/.test(value) ? Number(value) : -1;
}

// loadConfig reports problems with variable names only, but the closed code is all a cron mail gets.
function loadConfigOrFail(env: Env): ReturnType<typeof loadConfig> {
  try {
    const config = loadConfig(env);
    if (config.database.path === ":memory:" || !isAbsolute(config.database.path)) {
      throw new BackupError("config_invalid");
    }
    return config;
  } catch (error) {
    throw error instanceof BackupError ? error : new BackupError("config_invalid");
  }
}

export type { BackupErrorCode };
