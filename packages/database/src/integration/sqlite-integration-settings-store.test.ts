import { createInMemoryIntegrationSettingsStore } from "@anton/domain";
import { afterEach, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { runIntegrationSettingsStoreContract } from "../testing/integration-settings-store-contract.js";
import { createSqliteIntegrationSettingsStore } from "./sqlite-integration-settings-store.js";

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

runIntegrationSettingsStoreContract("sqlite", () =>
  createSqliteIntegrationSettingsStore(freshDatabase()),
);
runIntegrationSettingsStoreContract("in-memory", createInMemoryIntegrationSettingsStore);

it("migration 0018 refuses a malformed row at the SQL level and has no column for text", () => {
  const db = freshDatabase();
  const at = "2026-01-01T00:00:00.000Z";
  const insert = (integration: string, tool: string, enabled: number, when: string): void => {
    db.prepare("INSERT INTO integration_settings VALUES (?, ?, ?, ?)").run(
      integration,
      tool,
      enabled,
      when,
    );
  };
  expect(() => {
    insert("Native", "", 1, at);
  }).toThrow();
  expect(() => {
    insert("native", "Bad Tool", 1, at);
  }).toThrow();
  expect(() => {
    insert("native", "", 2, at);
  }).toThrow();
  expect(() => {
    insert("native", "", 1, "yesterday");
  }).toThrow();
  insert("native", "", 1, at);
  expect(() => {
    insert("native", "", 0, at);
  }).toThrow();
  const columns = db
    .prepare("SELECT name FROM pragma_table_info('integration_settings') ORDER BY cid")
    .all()
    .map((row) => row["name"]);
  expect(columns).toEqual(["integration_id", "tool_id", "enabled", "updated_at"]);
});

it("migration 0018 keeps audit rows and accepts the new event and resource types", () => {
  const db = freshDatabase();
  db.exec(
    `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
     VALUES ('aud_x', '2026-01-01T00:00:00.000Z', 'user', 'integration.toggled', 'integration',
             'intg_0123456789abcdef', '{"integrationId":"native","enabled":false}')`,
  );
  expect(db.prepare("SELECT count(*) AS n FROM audit_events").get()).toEqual({ n: 1 });
  expect(() => {
    db.exec("UPDATE audit_events SET actor = 'user'");
  }).toThrow(/append-only/);
});
