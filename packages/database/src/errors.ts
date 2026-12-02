export type DatabaseErrorCode =
  | "invalid_database_path"
  | "database_open_failed"
  | "database_pragma_failed"
  | "transaction_misuse"
  | "rollback_failed"
  | "invalid_migration_files"
  | "checksum_mismatch"
  | "database_ahead"
  | "out_of_order"
  | "migration_failed"
  | "backup_failed";

// Messages are fixed text plus a version or name. Never put SQL parameters,
// row data or file contents in a message: errors get logged. The cause, when
// it comes from SQLite or the file system, goes through `safeCause` first.
export class DatabaseError extends Error {
  readonly code: DatabaseErrorCode;

  constructor(code: DatabaseErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class MigrationError extends DatabaseError {}

export class TransactionError extends DatabaseError {}

export type SafeCause = { name: string; code?: string };

const MAX_CAUSE_CODE_LENGTH = 32;
// Upper-case for Node and SQLite codes (EPERM), lower-case for our own DatabaseError codes.
const CAUSE_CODE_PATTERN = /^[A-Za-z0-9_]+$/;

/**
 * Whitelist only: the message and stack of a SQLite or file system error can
 * quote a file path, so only the class name and a short code survive.
 */
export function safeCause(error: unknown): SafeCause {
  if (!(error instanceof Error)) {
    return { name: "UnknownError" };
  }
  const code = "code" in error ? error.code : undefined;
  const isShortCode =
    typeof code === "string" &&
    code.length <= MAX_CAUSE_CODE_LENGTH &&
    CAUSE_CODE_PATTERN.test(code);
  return isShortCode ? { name: error.name, code } : { name: error.name };
}
