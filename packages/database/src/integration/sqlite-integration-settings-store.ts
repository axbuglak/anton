import {
  CorruptRowError,
  RepositoryError,
  assertValidIntegrationSetting,
  type IntegrationSetting,
  type IntegrationSettingsStore,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn } from "../chat/row-columns.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withinTransaction } from "../with-transaction.js";

const CONSTRAINT_CODES = new Set([275, 1555, 2067, 787, 1299, 1811]);

function isConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    CONSTRAINT_CODES.has(error.errcode)
  );
}

/** The SQLite store of the user's integration choices (ADR-0047). Flags and ids only. */
export function createSqliteIntegrationSettingsStore(db: SqliteDatabase): IntegrationSettingsStore {
  const readAll = db.prepare(
    `SELECT integration_id, tool_id, enabled, updated_at FROM integration_settings
     ORDER BY integration_id, tool_id`,
  );
  const upsert = db.prepare(
    `INSERT INTO integration_settings (integration_id, tool_id, enabled, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (integration_id, tool_id) DO UPDATE SET enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
  );

  return {
    list() {
      return readAll.all().map((row): IntegrationSetting => {
        const enabled = readColumn(row, "enabled", z.number().int().min(0).max(1));
        const toolId = readColumn(row, "tool_id", z.string());
        const integrationId = readColumn(row, "integration_id", z.string());
        if (enabled !== 0 && enabled !== 1) throw new CorruptRowError(integrationId, "enabled");
        return {
          integrationId,
          toolId: toolId === "" ? null : toolId,
          enabled: enabled === 1,
          updatedAt: readColumn(row, "updated_at", isoUtcTimestampSchema),
        };
      });
    },

    save(setting, inTransaction) {
      assertValidIntegrationSetting(setting);
      try {
        // Joins an open transaction, so a caller can make this part of a larger atomic change.
        withinTransaction(db, () => {
          upsert.run(
            setting.integrationId,
            setting.toolId ?? "",
            setting.enabled ? 1 : 0,
            setting.updatedAt,
          );
          inTransaction?.();
        });
      } catch (error) {
        if (error instanceof RepositoryError || !isConstraintError(error)) throw error;
        throw new RepositoryError("invalid_integration_setting");
      }
    },
  };
}
