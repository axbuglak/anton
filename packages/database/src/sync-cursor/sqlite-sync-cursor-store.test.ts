import { createInMemorySyncCursorStore } from "@anton/domain";
import { afterEach, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { runSyncCursorStoreContract } from "../testing/sync-cursor-store-contract.js";
import { createSqliteSyncCursorStore } from "./sqlite-sync-cursor-store.js";

const open: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function freshDatabase(): SqliteDatabase {
  const db = openDatabase({ path: ":memory:" });
  open.push(db);
  migrateDatabase(db);
  return db;
}

runSyncCursorStoreContract("sqlite", () => createSqliteSyncCursorStore(freshDatabase()));
runSyncCursorStoreContract("in-memory", createInMemorySyncCursorStore);

it("migration 0019 refuses a malformed row at the SQL level", () => {
  const db = freshDatabase();
  const AT = "2026-01-01T00:00:00.000Z";
  const insert = (id: string, name: string, value: string, at: string): void => {
    db.prepare(
      `INSERT INTO sync_cursors (integration_id, cursor_name, cursor_value, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(id, name, value, at);
  };
  insert("telegram", "updates", "1", AT);
  expect(() => {
    insert("telegram", "u2", "", AT);
  }).toThrow();
  expect(() => {
    insert("telegram", "u2", "has space", AT);
  }).toThrow();
  expect(() => {
    insert("Bad", "u2", "1", AT);
  }).toThrow();
  expect(() => {
    insert("telegram", "u2", "1", "not a date");
  }).toThrow();
  expect(() => {
    insert("telegram", "u2", "x".repeat(513), AT);
  }).toThrow();
});
