export { DatabaseError, MigrationError, safeCause, TransactionError } from "./errors.js";
export type { DatabaseErrorCode, SafeCause } from "./errors.js";
export { DEFAULT_BUSY_TIMEOUT_MS, openDatabase } from "./open-database.js";
export type { OpenDatabaseOptions } from "./open-database.js";
export type { SqliteDatabase } from "./sqlite-database.js";
export { withTransaction } from "./with-transaction.js";
export {
  BACKUPS_DIRECTORY_NAME,
  BACKUPS_TO_KEEP,
  MAX_BACKUPS,
} from "./migrations/backup-database.js";
export { DEFAULT_MIGRATIONS_DIR, loadMigrations } from "./migrations/load-migrations.js";
export type { Migration } from "./migrations/load-migrations.js";
export { migrateDatabase } from "./migrations/migrate-database.js";
export type { MigrateDatabaseOptions, MigrationResult } from "./migrations/migrate-database.js";
export { createSqliteChatRepositories } from "./chat/create-sqlite-chat-repositories.js";
export { createSqliteMemoryRepository, createSqliteNoteIndexStore } from "./memory/index.js";
export { createSqliteAuditLog } from "./audit/sqlite-audit-log.js";
export type { SqliteAuditLogDeps } from "./audit/sqlite-audit-log.js";
export {
  MAX_SESSION_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_TOUCH_INTERVAL_MS,
  createSqliteAuthStore,
} from "./auth/sqlite-auth-store.js";
export type { SqliteAuthStoreDeps } from "./auth/sqlite-auth-store.js";
export { createSqliteMcpPinStore } from "./mcp/index.js";
export { createSqliteIntegrationSettingsStore } from "./integration/index.js";
export { createSqliteSyncCursorStore } from "./sync-cursor/index.js";
