import {
  assertValidSyncCursor,
  assertValidSyncCursorKey,
  compareSyncCursors,
} from "../sync-cursor.js";
import type { SyncCursor, SyncCursorStore } from "../sync-cursor.js";

/** Same observable behavior as the SQLite store; copies in and out. */
export function createInMemorySyncCursorStore(): SyncCursorStore {
  const rows = new Map<string, SyncCursor>();
  const keyOf = (integrationId: string, cursorName: string): string =>
    `${integrationId}\u0000${cursorName}`;
  return {
    get(integrationId, cursorName) {
      assertValidSyncCursorKey(integrationId, cursorName);
      const row = rows.get(keyOf(integrationId, cursorName));
      return row === undefined ? undefined : { ...row };
    },
    set(cursor) {
      assertValidSyncCursor(cursor);
      rows.set(keyOf(cursor.integrationId, cursor.cursorName), { ...cursor });
    },
    list(integrationId) {
      assertValidSyncCursorKey(integrationId, "x");
      return [...rows.values()]
        .filter((row) => row.integrationId === integrationId)
        .map((row) => ({ ...row }))
        .sort(compareSyncCursors);
    },
    delete(integrationId, cursorName) {
      assertValidSyncCursorKey(integrationId, cursorName);
      return rows.delete(keyOf(integrationId, cursorName));
    },
  };
}
