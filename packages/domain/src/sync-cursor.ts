import { RepositoryError } from "./repository-errors.js";

/**
 * Where an integration stopped reading an external source (spec 12.2, ADR-0056): a Telegram
 * `update_id`, a Home Assistant event index, a mail history id. The value is an OPAQUE, bounded
 * string that only the integration interprets. It is never content (no message text, no entity
 * state): a cursor says "how far", not "what".
 */
export interface SyncCursor {
  /** The owning integration, in the id shape of `integration_settings`. */
  readonly integrationId: string;
  /** A short slug naming the stream, e.g. `updates`. One integration may keep several. */
  readonly cursorName: string;
  readonly cursorValue: string;
  /** UTC ISO. */
  readonly updatedAt: string;
}

export interface SyncCursorStore {
  get(integrationId: string, cursorName: string): SyncCursor | undefined;
  /** Upserts one cursor. */
  set(cursor: SyncCursor): void;
  /** Every cursor of one integration, sorted by name. */
  list(integrationId: string): readonly SyncCursor[];
  /** Removes one cursor, for a re-sync. Returns whether a row existed. */
  delete(integrationId: string, cursorName: string): boolean;
}

/** The cursors of one integration, so it cannot read or write another's. */
export interface ScopedSyncCursors {
  get(cursorName: string): string | undefined;
  set(cursorName: string, cursorValue: string): void;
  delete(cursorName: string): boolean;
}

export const MAX_SYNC_CURSOR_VALUE_CHARS = 512;
const INTEGRATION_ID = /^[a-z][a-z0-9_.-]{0,63}$/;
const CURSOR_NAME = /^[a-z][a-z0-9_]{0,39}$/;
// Printable ASCII only: an opaque token never needs more, and it keeps text and control or
// bidirectional characters out of a column that is meant to hold a position.
const CURSOR_VALUE = /^[\x21-\x7e]+$/;

function isIsoUtc(value: string): boolean {
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

export function assertValidSyncCursorKey(integrationId: string, cursorName: string): void {
  if (!INTEGRATION_ID.test(integrationId) || !CURSOR_NAME.test(cursorName)) {
    throw new RepositoryError("invalid_sync_cursor");
  }
}

/** Throws `RepositoryError("invalid_sync_cursor")` and never echoes a value. */
export function assertValidSyncCursor(cursor: SyncCursor): void {
  assertValidSyncCursorKey(cursor.integrationId, cursor.cursorName);
  if (
    typeof cursor.cursorValue !== "string" ||
    cursor.cursorValue.length > MAX_SYNC_CURSOR_VALUE_CHARS ||
    !CURSOR_VALUE.test(cursor.cursorValue) ||
    !isIsoUtc(cursor.updatedAt)
  ) {
    throw new RepositoryError("invalid_sync_cursor");
  }
}

export function compareSyncCursors(left: SyncCursor, right: SyncCursor): number {
  if (left.cursorName === right.cursorName) return 0;
  return left.cursorName < right.cursorName ? -1 : 1;
}

/** Binds a store to one integration and the clock, which is all an integration needs. */
export function scopeSyncCursors(
  store: SyncCursorStore,
  integrationId: string,
  now: () => Date,
): ScopedSyncCursors {
  return {
    get: (cursorName) => store.get(integrationId, cursorName)?.cursorValue,
    set: (cursorName, cursorValue) => {
      store.set({ integrationId, cursorName, cursorValue, updatedAt: now().toISOString() });
    },
    delete: (cursorName) => store.delete(integrationId, cursorName),
  };
}
