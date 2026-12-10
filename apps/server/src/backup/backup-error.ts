// Closed list: a failed backup or restore prints only one of these codes. A message never holds a
// path, a key, a file name from the backup or a row value, because the output lands in cron mail
// and logs.
export const BACKUP_ERROR_CODES = [
  "invalid_arguments",
  "config_invalid",
  "backup_source_missing",
  "backup_output_exists",
  "backup_failed",
  "manifest_missing",
  "manifest_invalid",
  "checksum_mismatch",
  "schema_newer_than_code",
  "schema_mismatch",
  "target_not_empty",
  "vault_target_not_empty",
  "encryption_required",
  "database_in_use",
  "file_too_large",
  "vault_restore_failed",
  "key_missing",
  "key_invalid",
  "decrypt_failed",
  "integrity_check_failed",
  "row_count_mismatch",
  "restore_migration_failed",
  "restore_failed",
  "internal_error",
] as const;

export type BackupErrorCode = (typeof BACKUP_ERROR_CODES)[number];

export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, options?: { cause?: unknown }) {
    super(`Backup operation failed: ${code}`, options);
    this.name = "BackupError";
    this.code = code;
  }
}

/** The one line the CLIs print on failure. */
export function describeFailure(error: unknown): { code: BackupErrorCode; line: string } {
  const code = error instanceof BackupError ? error.code : "internal_error";
  return { code, line: `anton backup error: ${code}` };
}
