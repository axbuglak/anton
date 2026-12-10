import { createSqliteAuditLog } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { AuditLog, AuditRetention, Clock, IdGenerator } from "@anton/domain";
import type { Logger } from "../logging/logger.js";

export const AUDIT_FAILURE_LOG_INTERVAL_MS = 60_000;

/**
 * The one audit log of the process (ADR-0041). A failed telemetry write is logged by code and
 * event type only, never by content, and never stops the caller. A sink that keeps failing is
 * logged once, then at most once a minute with the number of failures since the last line.
 */
export function createAudit(parts: {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
}): AuditLog & AuditRetention {
  let lastLoggedAt: number | undefined;
  let suppressed = 0;
  return createSqliteAuditLog(parts.database, {
    clock: parts.clock,
    ids: parts.ids,
    onFailure: (code, type) => {
      const now = parts.clock.now().getTime();
      if (lastLoggedAt !== undefined && now - lastLoggedAt < AUDIT_FAILURE_LOG_INTERVAL_MS) {
        suppressed += 1;
        return;
      }
      parts.logger.error({ code, eventType: type, suppressed }, "audit write failed");
      lastLoggedAt = now;
      suppressed = 0;
    },
  });
}
