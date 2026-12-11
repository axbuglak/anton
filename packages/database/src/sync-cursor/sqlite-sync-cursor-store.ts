import {
  RepositoryError,
  assertValidSyncCursor,
  assertValidSyncCursorKey,
  type SyncCursor,
  type SyncCursorStore,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn } from "../chat/row-columns.js";
import type { SqliteDatabase } from "../sqlite-database.js";

function toCursor(row: Readonly<Record<string, unknown>>): SyncCursor {
  return {
    integrationId: readColumn(row, "integration_id", z.string()),
    cursorName: readColumn(row, "cursor_name", z.string()),
    cursorValue: readColumn(row, "cursor_value", z.string()),
    updatedAt: readColumn(row, "updated_at", isoUtcTimestampSchema),
  };
}

/** The SQLite store of sync cursors (ADR-0056). Opaque positions only, never content. */
export function createSqliteSyncCursorStore(db: SqliteDatabase): SyncCursorStore {
  const read = db.prepare(
    `SELECT integration_id, cursor_name, cursor_value, updated_at FROM sync_cursors
     WHERE integration_id = ? AND cursor_name = ?`,
  );
  const readAll = db.prepare(
    `SELECT integration_id, cursor_name, cursor_value, updated_at FROM sync_cursors
     WHERE integration_id = ? ORDER BY cursor_name`,
  );
  const upsert = db.prepare(
    `INSERT INTO sync_cursors (integration_id, cursor_name, cursor_value, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (integration_id, cursor_name) DO UPDATE SET cursor_value = excluded.cursor_value,
       updated_at = excluded.updated_at`,
  );
  const removeRow = db.prepare(
    `DELETE FROM sync_cursors WHERE integration_id = ? AND cursor_name = ?`,
  );

  return {
    get(integrationId, cursorName) {
      assertValidSyncCursorKey(integrationId, cursorName);
      const row = read.get(integrationId, cursorName);
      return row === undefined ? undefined : toCursor(row);
    },
    set(cursor) {
      assertValidSyncCursor(cursor);
      try {
        upsert.run(cursor.integrationId, cursor.cursorName, cursor.cursorValue, cursor.updatedAt);
      } catch {
        // A CHECK the domain rules missed: a fixed code, never the driver text.
        throw new RepositoryError("invalid_sync_cursor");
      }
    },
    list(integrationId) {
      assertValidSyncCursorKey(integrationId, "x");
      return readAll.all(integrationId).map(toCursor);
    },
    delete(integrationId, cursorName) {
      assertValidSyncCursorKey(integrationId, cursorName);
      return Number(removeRow.run(integrationId, cursorName).changes) > 0;
    },
  };
}
